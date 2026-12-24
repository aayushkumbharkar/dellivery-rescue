/**
 * NDR ingestion into D1: one case per TMS ndr_id, whatever the source
 * (open poll, closed reconciliation, webhook re-read, lookup).
 *
 * Dedupe:
 *  - primary: UNIQUE(tenant_id, ndr_id) and deterministic ids derived from it,
 *    so a webhook and the poller racing on one NDR produce ONE case;
 *  - secondary: UNIQUE(tenant_id, shipment_id, attempt_no) (tenant + AWB + attempt).
 *  - Known ndr_ids on a page are pre-selected, so repeated scans spend no crypto.
 *
 * Privacy: customer name, phone and address are stored only as v1 AES-GCM
 * ciphertext; the contact identity is a tenant+brand-scoped HMAC; the courier
 * remark is stored masked; timeline details carry ids and codes only.
 *
 * Lifecycle: a newer attempt for a shipment consumes verified reattempts made
 * before it (the booking was used), releasing the one-active-booking slot.
 * Ingestion never sets a shipment's TMS status from list data (list items carry
 * none); shipment status comes only from shipment reads.
 */
import { normalizeReasonCode } from "../../domain/cases/reason";
import { scrub } from "../../domain/logging/logger";
import { encryptField } from "../../domain/privacy/crypto";
import { contactIdentityHmac, normalizePhone } from "../../domain/optout/scope";
import type { TmsNdrEvent } from "../../shared/contracts/tms";
import { canonicalJson, sha256Hex } from "../../domain/ledger/idempotency";

export type IngestSource = "poll" | "webhook" | "lookup" | "eval";

export interface IngestStats {
  processed: number;
  new: number;
  duplicates: number;
  invalid: number;
  closedMarked: number;
  reattemptsConsumed: number;
  noContact: number;
  /** Stage 3 (R2): NDRs stored with an unknown/empty/malformed reason code, as Ops items. */
  quarantined: number;
}

export const emptyIngestStats = (): IngestStats => ({ processed: 0, new: 0, duplicates: 0, invalid: 0, closedMarked: 0, reattemptsConsumed: 0, noContact: 0, quarantined: 0 });

export interface IngestKeys {
  dataKeyB64: string;
  identityHmacKeyB64: string;
}

const LANGS = new Set(["en", "hi", "hinglish", "ta"]);

async function did(prefix: string, ...parts: string[]): Promise<string> {
  return `${prefix}_${(await sha256Hex(parts.join("|"))).slice(0, 32)}`;
}

export class NdrIngestor {
  constructor(
    private readonly db: D1Database,
    private readonly keys: IngestKeys,
  ) {
    if (!keys.dataKeyB64) throw new Error("DATA_ENCRYPTION_KEY is not configured");
    if (!keys.identityHmacKeyB64) throw new Error("IDENTITY_HMAC_KEY is not configured");
  }

  /**
   * Ingests one page (or one webhook/lookup item). `tmsStatus` is the feed the
   * items came from ("closed" marks existing cases closed at the TMS).
   */
  async ingest(tenantId: string, items: readonly TmsNdrEvent[], source: IngestSource, tmsStatus: "open" | "closed" | null, now: number): Promise<IngestStats> {
    const st = emptyIngestStats();
    if (items.length === 0) return st;
    const ids = [...new Set(items.map((i) => i.ndr_id))];
    const known = new Map<string, string | null>();
    // D1 caps bound parameters per statement; chunk the lookup.
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const { results } = await this.db
        .prepare(`SELECT ndr_id, tms_status FROM ndr_cases WHERE tenant_id = ? AND ndr_id IN (${chunk.map(() => "?").join(", ")})`)
        .bind(tenantId, ...chunk)
        .all<{ ndr_id: string; tms_status: string | null }>();
      for (const r of results) known.set(r.ndr_id, r.tms_status);
    }

    const stmts: D1PreparedStatement[] = [];
    const caseInsertIdx: number[] = [];
    const consumeIdx: number[] = [];
    const seenOnPage = new Set<string>();
    for (const item of items) {
      st.processed++;
      if (seenOnPage.has(item.ndr_id) || known.has(item.ndr_id)) {
        st.duplicates++;
        if (tmsStatus === "closed" && known.has(item.ndr_id) && known.get(item.ndr_id) !== "closed") {
          stmts.push(
            this.db
              .prepare("UPDATE ndr_cases SET tms_status = 'closed', tms_status_observed_at = ?, updated_at = ? WHERE tenant_id = ? AND ndr_id = ? AND (tms_status IS NULL OR tms_status <> 'closed')")
              .bind(now, now, tenantId, item.ndr_id),
          );
          known.set(item.ndr_id, "closed");
          st.closedMarked++;
        }
        seenOnPage.add(item.ndr_id);
        continue;
      }
      seenOnPage.add(item.ndr_id);
      // A non-positive attempt number cannot be placed in the case model: invalid.
      // An unfamiliar reason code is NOT invalid: it is stored and quarantined (R2).
      if (item.attempt_no < 1) {
        st.invalid++;
        continue;
      }
      const built = await this.buildInsert(tenantId, item, source, tmsStatus, now);
      if (!built.customer) st.noContact++;
      if (built.quarantined) st.quarantined++;
      for (const s of built.stmts) {
        if (s.tag === "case") caseInsertIdx.push(stmts.length);
        if (s.tag === "consume") consumeIdx.push(stmts.length);
        stmts.push(s.stmt);
      }
    }
    if (stmts.length === 0) return st;
    // One batch = one transaction: a page is ingested completely or not at all.
    const res = await this.db.batch(stmts);
    for (const i of caseInsertIdx) {
      if ((res[i]?.meta.changes ?? 0) > 0) st.new++;
      else st.duplicates++; // lost a race (webhook vs poller) or same shipment+attempt under another ndr_id
    }
    for (const i of consumeIdx) st.reattemptsConsumed += res[i]?.meta.changes ?? 0;
    return st;
  }

  private async buildInsert(
    tenantId: string,
    n: TmsNdrEvent,
    source: IngestSource,
    tmsStatus: "open" | "closed" | null,
    now: number,
  ): Promise<{ customer: boolean; quarantined: boolean; stmts: { tag: string; stmt: D1PreparedStatement }[] }> {
    const db = this.db;
    const k = this.keys;
    const brandId = await did("brd", tenantId, n.brand);
    const shipmentId = await did("shp", tenantId, n.awb);
    const caseId = await did("case", tenantId, n.ndr_id);
    const contentHash = await sha256Hex(canonicalJson(n));
    const phone = normalizePhone(n.customer.phone);
    const reason = normalizeReasonCode(n.reason_code);
    // Ops queue at ingestion (R2, R3). Known-reason cases with a contact stay
    // 'unchecked': eligibility is decided on FRESH reads before any outreach (R1).
    const opsCode = !reason.known ? "UNKNOWN_REASON_CODE" : !phone ? "NO_CONTACT" : null;
    const out: { tag: string; stmt: D1PreparedStatement }[] = [];

    out.push({ tag: "brand", stmt: db.prepare("INSERT OR IGNORE INTO brands (id, tenant_id, name, created_at) VALUES (?, ?, ?, ?)").bind(brandId, tenantId, n.brand, now) });

    let customerId: string | null = null;
    if (phone) {
      const contactHmac = await contactIdentityHmac(k.identityHmacKeyB64, tenantId, brandId, phone);
      customerId = await did("cus", tenantId, brandId, contactHmac);
      const lang = n.customer.preferred_language && LANGS.has(n.customer.preferred_language) ? n.customer.preferred_language : null;
      out.push({
        tag: "customer",
        stmt: db
          .prepare("INSERT OR IGNORE INTO customers (id, tenant_id, brand_id, name_ct, preferred_language, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(customerId, tenantId, brandId, await encryptField(k.dataKeyB64, n.customer.name, `customer.name:${tenantId}:${customerId}`), lang, now),
      });
      const identId = await did("cid", tenantId, brandId, contactHmac);
      out.push({
        tag: "identifier",
        stmt: db
          .prepare("INSERT OR IGNORE INTO customer_identifiers (id, tenant_id, brand_id, customer_id, kind, identifier_hmac, value_ct, created_at) VALUES (?, ?, ?, ?, 'phone', ?, ?, ?)")
          .bind(identId, tenantId, brandId, customerId, contactHmac, await encryptField(k.dataKeyB64, phone, `customer_identifier.value:${tenantId}:${identId}`), now),
      });
    }

    const addressCt = await encryptField(k.dataKeyB64, JSON.stringify(n.address), `shipment.address:${tenantId}:${shipmentId}`);
    out.push({
      tag: "shipment",
      stmt: db
        .prepare(
          `INSERT OR IGNORE INTO shipments (id, tenant_id, brand_id, customer_id, awb, status, payment_mode, cod_amount, address_ct, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'NDR', ?, ?, ?, ?, ?)`,
        )
        .bind(shipmentId, tenantId, brandId, customerId, n.awb, n.payment_mode, n.cod_amount, addressCt, now, now),
    });

    const remark = scrub(n.courier_remark, [n.customer.name, n.customer.phone, n.address.line1, n.address.city, n.address.pincode, n.address.landmark ?? ""]).slice(0, 500);
    out.push({
      tag: "case",
      stmt: db
        .prepare(
          `INSERT OR IGNORE INTO ndr_cases (id, tenant_id, shipment_id, ndr_id, attempt_no, reason_code, reason_code_raw, courier_remark_masked, attempted_at, source,
             content_hash, status, tms_status, tms_status_observed_at, eligibility, eligibility_code, eligibility_checked_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          caseId, tenantId, shipmentId, n.ndr_id, n.attempt_no, reason.code, reason.known ? null : reason.raw, remark, n.attempted_at, source,
          contentHash, opsCode ? "needs_ops_review" : "open", tmsStatus, tmsStatus ? now : null,
          opsCode ? "needs_ops_review" : "unchecked", opsCode, opsCode ? now : null, now, now,
        ),
    });

    // Timeline: only if this statement batch actually created the case (ids and codes only).
    const onlyIfNew = `WHERE NOT EXISTS (SELECT 1 FROM shipment_timeline WHERE tenant_id = ? AND case_id = ? AND event_type = ?)
             AND EXISTS (SELECT 1 FROM ndr_cases WHERE tenant_id = ? AND id = ?)`;
    out.push({
      tag: "timeline",
      stmt: db
        .prepare(
          `INSERT INTO shipment_timeline (tenant_id, shipment_id, case_id, event_type, actor, detail_json, at)
           SELECT ?, ?, ?, 'ndr_ingested', 'tms', json_object('ndr_id', ?, 'source', ?, 'attempt_no', ?, 'reason_code', ?), ?
           ${onlyIfNew}`,
        )
        .bind(tenantId, shipmentId, caseId, n.ndr_id, source, n.attempt_no, reason.code, now, tenantId, caseId, "ndr_ingested", tenantId, caseId),
    });
    if (opsCode) {
      out.push({
        tag: "timeline_ops",
        stmt: db
          .prepare(
            `INSERT INTO shipment_timeline (tenant_id, shipment_id, case_id, event_type, actor, detail_json, at)
             SELECT ?, ?, ?, 'escalated_to_ops', 'system', json_object('code', ?, 'stage', 'ingestion', 'reason_problem', ?), ?
             ${onlyIfNew}`,
          )
          .bind(tenantId, shipmentId, caseId, opsCode, reason.problem, now, tenantId, caseId, "escalated_to_ops", tenantId, caseId),
      });
    }

    // A newer failed attempt means any reattempt verified before it was used.
    const attemptedMs = Date.parse(n.attempted_at);
    if (n.attempt_no > 1 && Number.isFinite(attemptedMs)) {
      out.push({
        tag: "consume",
        stmt: db
          .prepare(
            `UPDATE shipment_actions SET consumed_at = ?, updated_at = ?
             WHERE tenant_id = ? AND shipment_id = ? AND action_type = 'reattempt' AND status = 'verified' AND consumed_at IS NULL
               AND verified_at IS NOT NULL AND verified_at < ?`,
          )
          .bind(now, now, tenantId, shipmentId, attemptedMs),
      });
    }
    return { customer: customerId !== null, quarantined: !reason.known, stmts: out };
  }
}

/** Stable id for a tenant's NDR case (exported for the case service). */
export function caseIdFor(tenantId: string, ndrId: string): Promise<string> {
  return did("case", tenantId, ndrId);
}

/** Stable id for a tenant's brand (exported for webhook/eval paths). */
export function brandIdFor(tenantId: string, brand: string): Promise<string> {
  return did("brd", tenantId, brand);
}

/** Stable id for a tenant's shipment. */
export function shipmentIdFor(tenantId: string, awb: string): Promise<string> {
  return did("shp", tenantId, awb);
}
