/**
 * D1 suppression store (customer_opt_outs), decision D-2:
 *  - production tenants: scope 'contact' = tenant + brand + HMAC(normalized phone);
 *  - evaluator tenants with EVAL_API_ENABLED=true: scope 'shipment' (the scope is
 *    resolved by the caller with consentTarget);
 *  - production, no phone on record: scope 'shipment' (D1 refuses it when a contact is known).
 * Recording is idempotent (unique indexes) and fails loudly: a caller that gets no error may rely on it. A lookup checks both scopes, so a
 * contact-level opt-out also silences an evaluator shipment of that contact.
 * Checked at the moment of use: opener, every turn, and reminder fire time.
 */
import { sha256Hex } from "../../domain/ledger/idempotency";
import type { SuppressionLookup, SuppressionRecord, SuppressionStore } from "../../domain/optout/scope";
import type { Clock } from "../../domain/time/ist";
import { isContactOfConversation } from "./consent-target";

export type OptOutSource = "stop_command" | "natural_language" | "operator" | "tms";

const covers = (o: string) => `${o}.tenant_id = conversations.tenant_id
      AND ((${o}.scope = 'contact' AND ${o}.brand_id = conversations.brand_id AND ${isContactOfConversation(`${o}.contact_hmac`)})
        OR (${o}.scope = 'shipment' AND ${o}.shipment_id = conversations.shipment_id))`;
/** Opt-out `o` covers this `conversations` row. */
export const OPT_OUT_COVERS_SQL = covers("o");

/**
 * The customer opted out themselves and has not been told so: STOP is confirmed exactly once. An earlier opt-out
 * of the shipment alone does not answer for a later one of the contact.
 */
export const CONFIRMATION_OWED_SQL = `EXISTS (SELECT 1 FROM customer_opt_outs o WHERE ${OPT_OUT_COVERS_SQL} AND o.source IN ('stop_command', 'natural_language') AND o.confirmed_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM customer_opt_outs e WHERE ${covers("e")} AND (e.scope = 'contact' OR o.scope = 'shipment') AND (e.confirmed_at IS NOT NULL OR e.source IN ('operator', 'tms'))))`;

export class D1SuppressionStore implements SuppressionStore {
  constructor(
    private readonly db: D1Database,
    private readonly clock: Clock,
  ) {}

  /** True when this call recorded it, false when it already stood. */
  async record(r: SuppressionRecord & { source?: OptOutSource }): Promise<boolean> {
    const key = r.scope === "contact" ? `${r.tenantId}|${r.brandId}|contact|${r.contactHmac}` : `${r.tenantId}|shipment|${r.shipmentId}`;
    const id = `opt_${(await sha256Hex(key)).slice(0, 32)}`;
    const res = await this.db
      .prepare(
        `INSERT OR IGNORE INTO customer_opt_outs (id, tenant_id, brand_id, scope, contact_hmac, shipment_id, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, r.tenantId, r.brandId, r.scope, r.contactHmac || null, r.scope === "shipment" ? r.shipmentId : null, r.source ?? "stop_command", this.clock.now())
      .run();
    if ((res.meta.changes ?? 0) > 0) return true;
    // OR IGNORE also skips a row that breaks a CHECK: only a row that is really there counts as recorded.
    if (!(await this.isSuppressed(r))) throw new Error("opt-out was not recorded");
    return false;
  }

  /** The widest opt-out that covers this shipment: 'shipment' must not be shown as the customer's. */
  async scopeOf(q: SuppressionLookup): Promise<"contact" | "shipment" | null> {
    const row = await this.db
      .prepare(
        `SELECT scope FROM customer_opt_outs WHERE tenant_id = ?1 AND ((scope = 'contact' AND brand_id = ?2 AND contact_hmac = ?3) OR (scope = 'shipment' AND shipment_id = ?4))
         ORDER BY scope LIMIT 1`,
      )
      .bind(q.tenantId, q.brandId, q.contactHmac || "-", q.shipmentId)
      .first<{ scope: "contact" | "shipment" }>();
    return row?.scope ?? null;
  }

  async isSuppressed(q: SuppressionLookup): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT 1 AS hit FROM customer_opt_outs
         WHERE tenant_id = ?1 AND ((scope = 'contact' AND brand_id = ?2 AND contact_hmac = ?3) OR (scope = 'shipment' AND shipment_id = ?4))
         LIMIT 1`,
      )
      .bind(q.tenantId, q.brandId, q.contactHmac || "-", q.shipmentId)
      .first<{ hit: number }>();
    return row !== null;
  }
}
