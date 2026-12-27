/**
 * Ops console reads (Stage 6). Every query takes the operator's tenant id and nothing else decides
 * the tenant. Queries are set-based: D1 Free allows 50 queries per request.
 */
import { decryptField } from "../../domain/privacy/crypto";
import type { CaseFacts, VerifiedType } from "../console/metrics";

export interface CaseFilters {
  brandId?: string | undefined;
  reason?: string | undefined;
  status?: string | undefined;
  language?: string | undefined;
  awb?: string | undefined;
  escalated?: boolean | undefined;
  optedOut?: boolean | undefined;
  /** Live conversations where the customer replied and then stopped (no reminder covers these). */
  silentBefore?: number | undefined;
  fromMs?: number | undefined;
  toMs?: number | undefined;
}

export interface CaseListRow {
  id: string;
  awb: string;
  brandId: string;
  brand: string;
  reason: string;
  status: string;
  outcome: string | null;
  attemptNo: number;
  eligibilityCode: string | null;
  shipmentStatus: string;
  language: string | null;
  conversationId: string | null;
  conversationState: string | null;
  escalated: boolean;
  optedOut: boolean;
  createdAt: number;
  updatedAt: number;
}

const OPTED_SQL = `(s.opted_out = 1 OR EXISTS (SELECT 1 FROM customer_opt_outs o WHERE o.tenant_id = c.tenant_id AND (
    (o.scope = 'shipment' AND o.shipment_id = s.id)
    OR (o.scope = 'contact' AND o.brand_id = s.brand_id AND (o.contact_hmac = v.contact_hmac
        OR o.contact_hmac IN (SELECT ci.identifier_hmac FROM customer_identifiers ci WHERE ci.tenant_id = s.tenant_id AND ci.customer_id = s.customer_id))))))`;
const ESCALATED_SQL = `(c.status NOT IN ('resolved', 'closed') AND (c.status IN ('escalated', 'needs_ops_review') OR c.eligibility = 'needs_ops_review' OR COALESCE(v.state, '') IN ('escalated', 'needs_ops_review')))`;
const LANGUAGE_SQL = `COALESCE(v.language, cu.preferred_language)`;
const CASE_FROM = `FROM ndr_cases c
  JOIN shipments s ON s.tenant_id = c.tenant_id AND s.id = c.shipment_id
  JOIN brands b ON b.tenant_id = s.tenant_id AND b.id = s.brand_id
  LEFT JOIN customers cu ON cu.tenant_id = s.tenant_id AND cu.id = s.customer_id
  LEFT JOIN conversations v ON v.rowid = (SELECT MAX(x.rowid) FROM conversations x WHERE x.tenant_id = c.tenant_id AND x.case_id = c.id)`;

function where(tenantId: string, f: CaseFilters): { sql: string; binds: unknown[] } {
  const parts = ["c.tenant_id = ?"];
  const binds: unknown[] = [tenantId];
  const add = (sql: string, ...b: unknown[]) => {
    parts.push(sql);
    binds.push(...b);
  };
  if (f.brandId) add("s.brand_id = ?", f.brandId);
  if (f.reason) add("c.reason_code = ?", f.reason);
  if (f.status) add("c.status = ?", f.status);
  if (f.language) add(`${LANGUAGE_SQL} = ?`, f.language);
  if (f.awb) add("s.awb = ?", f.awb);
  if (f.escalated !== undefined) add(f.escalated ? ESCALATED_SQL : `NOT ${ESCALATED_SQL}`);
  if (f.optedOut !== undefined) add(f.optedOut ? OPTED_SQL : `NOT ${OPTED_SQL}`);
  if (f.silentBefore !== undefined) add("v.state IN ('awaiting_reply', 'collecting_fields', 'awaiting_confirmation') AND v.last_inbound_at IS NOT NULL AND v.last_inbound_at < ?", f.silentBefore);
  if (f.fromMs !== undefined) add("c.created_at >= ?", f.fromMs);
  if (f.toMs !== undefined) add("c.created_at < ?", f.toMs);
  return { sql: parts.join(" AND "), binds };
}

export async function listCases(db: D1Database, tenantId: string, f: CaseFilters, page: number, pageSize: number): Promise<{ total: number; cases: CaseListRow[] }> {
  const w = where(tenantId, f);
  const [count, rows] = await db.batch<Record<string, unknown>>([
    db.prepare(`SELECT COUNT(*) AS n ${CASE_FROM} WHERE ${w.sql}`).bind(...w.binds),
    db
      .prepare(
        `SELECT c.id AS id, s.awb AS awb, b.id AS brandId, b.name AS brand, c.reason_code AS reason, c.status AS status, c.outcome AS outcome,
           c.attempt_no AS attemptNo, c.eligibility_code AS eligibilityCode, s.status AS shipmentStatus, ${LANGUAGE_SQL} AS language,
           v.id AS conversationId, v.state AS conversationState, ${ESCALATED_SQL} AS escalated, ${OPTED_SQL} AS optedOut,
           c.created_at AS createdAt, c.updated_at AS updatedAt
         ${CASE_FROM} WHERE ${w.sql} ORDER BY c.updated_at DESC, c.id LIMIT ? OFFSET ?`,
      )
      .bind(...w.binds, pageSize, (page - 1) * pageSize),
  ]);
  return {
    total: Number(count!.results[0]?.n ?? 0),
    cases: rows!.results.map((r) => ({ ...(r as unknown as CaseListRow), escalated: !!r.escalated, optedOut: !!r.optedOut })),
  };
}

export async function listBrands(db: D1Database, tenantId: string): Promise<{ id: string; name: string }[]> {
  return (await db.prepare("SELECT id, name FROM brands WHERE tenant_id = ? ORDER BY name").bind(tenantId).all<{ id: string; name: string }>()).results;
}

export interface CaseDetailRow {
  id: string;
  shipment_id: string;
  awb: string;
  brand_id: string;
  brand: string;
  reason_code: string;
  status: string;
  outcome: string | null;
  attempt_no: number;
  attempted_at: string;
  eligibility_code: string | null;
  created_at: number;
  shipment_status: string;
  payment_mode: string | null;
  cod_amount: number | null;
  next_attempt_date: string | null;
  next_attempt_slot: string | null;
  opted_out: number;
  rto_verified_at: number | null;
  last_read_at: number | null;
  address_ct: string | null;
  customer_id: string | null;
  name_ct: string | null;
  identifier_id: string | null;
  phone_ct: string | null;
  phone_hmac: string | null;
}

export async function getCase(db: D1Database, tenantId: string, caseId: string): Promise<CaseDetailRow | null> {
  return db
    .prepare(
      `SELECT c.id, c.shipment_id, s.awb, s.brand_id, b.name AS brand, c.reason_code, c.status, c.outcome, c.attempt_no, c.attempted_at, c.eligibility_code, c.created_at,
         s.status AS shipment_status, s.payment_mode, s.cod_amount, s.next_attempt_date, s.next_attempt_slot, s.opted_out, s.rto_verified_at, s.last_read_at, s.address_ct,
         s.customer_id, cu.name_ct, ci.id AS identifier_id, ci.value_ct AS phone_ct, ci.identifier_hmac AS phone_hmac
       FROM ndr_cases c
       JOIN shipments s ON s.tenant_id = c.tenant_id AND s.id = c.shipment_id
       JOIN brands b ON b.tenant_id = s.tenant_id AND b.id = s.brand_id
       LEFT JOIN customers cu ON cu.tenant_id = s.tenant_id AND cu.id = s.customer_id
       LEFT JOIN customer_identifiers ci ON ci.tenant_id = s.tenant_id AND ci.customer_id = s.customer_id AND ci.kind = 'phone'
       WHERE c.tenant_id = ? AND c.id = ? LIMIT 1`,
    )
    .bind(tenantId, caseId)
    .first<CaseDetailRow>();
}

export interface TimelineRow {
  eventType: string;
  actor: string;
  caseId: string | null;
  conversationId: string | null;
  detail: Record<string, unknown>;
  at: number;
}

/** The SHIPMENT's timeline (all its attempts), newest 500, in order. */
export const timelineOf = (db: D1Database, tenantId: string, shipmentId: string): D1PreparedStatement =>
  db
    .prepare("SELECT id, event_type, actor, case_id, conversation_id, detail_json, at FROM shipment_timeline WHERE tenant_id = ? AND shipment_id = ? ORDER BY id DESC LIMIT 500")
    .bind(tenantId, shipmentId);
export function readTimeline(rows: unknown[]): TimelineRow[] {
  const results = rows as { event_type: string; actor: string; case_id: string | null; conversation_id: string | null; detail_json: string; at: number }[];
  return results.toReversed().map((r) => ({ eventType: r.event_type, actor: r.actor, caseId: r.case_id, conversationId: r.conversation_id, detail: JSON.parse(r.detail_json) as Record<string, unknown>, at: r.at }));
}

export interface AuditEntry {
  tenantId: string;
  actorId: string;
  action: string;
  targetType: string;
  targetId: string;
  detail: Record<string, string | number | boolean | null>;
  at: number;
}

export function auditStmt(db: D1Database, a: AuditEntry, when: { sql: string; binds: unknown[] } = { sql: "1", binds: [] }): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO audit_events (tenant_id, actor_type, actor_id, action, target_type, target_id, detail_json, at)
       SELECT ?, 'operator', ?, ?, ?, ?, ?, ? WHERE ${when.sql}`,
    )
    .bind(a.tenantId, a.actorId, a.action, a.targetType, a.targetId, JSON.stringify(a.detail), a.at, ...when.binds);
}

/** SQL fragment: no audit row yet carries this request id for this target. */
export const UNUSED_REQUEST_SQL = "NOT EXISTS (SELECT 1 FROM audit_events WHERE tenant_id = ? AND action = ? AND target_id = ? AND json_extract(detail_json, '$.request_id') = ?)";

/** The audit row an operator already wrote for this request id, if any. */
export async function auditByRequest(db: D1Database, tenantId: string, action: string, targetId: string, requestId: string): Promise<{ actorId: string; detail: Record<string, unknown> } | null> {
  const r = await db
    .prepare("SELECT actor_id, detail_json FROM audit_events WHERE tenant_id = ? AND action = ? AND target_id = ? AND json_extract(detail_json, '$.request_id') = ? LIMIT 1")
    .bind(tenantId, action, targetId, requestId)
    .first<{ actor_id: string; detail_json: string }>();
  return r ? { actorId: r.actor_id, detail: JSON.parse(r.detail_json) as Record<string, unknown> } : null;
}

// ---------------------------------------------------------------- metrics

export async function metricFacts(
  db: D1Database,
  dataKeyB64: string,
  tenantId: string,
  f: CaseFilters,
): Promise<{ facts: CaseFacts[]; costMicroUsd: number | null }> {
  const w = where(tenantId, f);
  const cohort = `SELECT c.id ${CASE_FROM} WHERE ${w.sql}`;
  // CROSS JOIN fixes the order: the case's conversations first. Left to choose, SQLite read every message of the tenant for every case.
  const outboundAt = `(SELECT MIN(m.created_at) FROM conversations x CROSS JOIN messages m ON m.tenant_id = x.tenant_id AND m.conversation_id = x.id
      WHERE x.tenant_id = c.tenant_id AND x.case_id = c.id AND m.direction = 'outbound')`;
  const [cases, actions, events, cost] = await db.batch<Record<string, unknown>>([
    db
      .prepare(
        `SELECT c.id, c.shipment_id, c.created_at, c.attempt_no, c.attempted_at, c.status, s.status AS shipment_status, s.last_read_at, ${OPTED_SQL} AS suppressed,
           ${outboundAt} AS first_outbound,
           EXISTS (SELECT 1 FROM conversations x CROSS JOIN messages m ON m.tenant_id = x.tenant_id AND m.conversation_id = x.id
             WHERE x.tenant_id = c.tenant_id AND x.case_id = c.id AND m.direction = 'inbound') AS has_inbound,
           (SELECT MIN(t.at) FROM shipment_timeline t WHERE t.tenant_id = c.tenant_id AND t.shipment_id = s.id AND t.case_id = c.id
             AND t.event_type = 'conversation_closed' AND json_extract(t.detail_json, '$.state') = 'closed_polite') AS polite_at,
           (SELECT MIN(t.at) FROM shipment_timeline t WHERE t.tenant_id = c.tenant_id AND t.shipment_id = s.id
             AND t.event_type = 'delivery_outcome' AND upper(json_extract(t.detail_json, '$.status')) = 'DELIVERED') AS delivered_event_at,
           EXISTS (SELECT 1 FROM shipment_actions a JOIN ndr_cases k ON k.tenant_id = a.tenant_id AND k.id = a.case_id
             WHERE a.tenant_id = c.tenant_id AND a.shipment_id = s.id AND a.status = 'verified' AND a.action_type IN ('reattempt', 'address_update') AND k.attempt_no > c.attempt_no) AS later_booking,
           EXISTS (SELECT 1 FROM shipment_actions a WHERE a.tenant_id = c.tenant_id AND a.shipment_id = s.id AND a.status = 'verified' AND a.action_type = 'rto') AS rto_by_us
         ${CASE_FROM} WHERE ${w.sql}`,
      )
      .bind(...w.binds),
    db
      .prepare(`SELECT id, case_id, action_type, status, verified_at, updated_at, payload_ct FROM shipment_actions WHERE tenant_id = ? AND case_id IN (${cohort}) AND status IN ('verified', 'needs_human_review')`)
      .bind(tenantId, ...w.binds),
    db
      .prepare(`SELECT case_id, event_type, json_extract(detail_json, '$.code') AS code FROM shipment_timeline WHERE tenant_id = ? AND case_id IN (${cohort}) AND event_type IN ('escalated_to_ops', 'action_needs_human_review')`)
      .bind(tenantId, ...w.binds),
    db
      .prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(cost_micro_usd), 0) AS total FROM cost_events WHERE tenant_id = ? AND conversation_id IN (SELECT id FROM conversations WHERE tenant_id = ? AND case_id IN (${cohort}))`)
      .bind(tenantId, tenantId, ...w.binds),
  ]);

  const facts = new Map<string, CaseFacts>();
  for (const r of cases!.results) {
    const attempted = Date.parse(String(r.attempted_at));
    const delivered = String(r.shipment_status).toUpperCase() === "DELIVERED" ? (r.last_read_at as number | null) : null;
    facts.set(String(r.id), {
      caseId: String(r.id),
      shipmentId: String(r.shipment_id),
      createdAt: Number(r.created_at),
      attemptNo: Number(r.attempt_no),
      attemptedAt: Number.isFinite(attempted) ? attempted : null,
      caseStatus: String(r.status),
      firstOutboundAt: r.first_outbound as number | null,
      hasInbound: !!r.has_inbound,
      politeClosedAt: r.polite_at as number | null,
      verified: [],
      laterBooking: !!r.later_booking,
      lastReviewAt: null,
      rtoByUs: !!r.rto_by_us,
      shipmentStatus: String(r.shipment_status),
      deliveredAt: (r.delivered_event_at as number | null) ?? delivered,
      suppressed: !!r.suppressed,
      escalationTriggers: [],
    });
  }
  for (const a of actions!.results) {
    const fact = facts.get(String(a.case_id));
    if (!fact) continue;
    if (a.status === "needs_human_review") {
      fact.lastReviewAt = Math.max(fact.lastReviewAt ?? 0, Number(a.updated_at));
      continue;
    }
    let date: string | null = null;
    if (a.action_type === "reattempt" && typeof a.payload_ct === "string") {
      const body = JSON.parse(await decryptField(dataKeyB64, a.payload_ct, `shipment_action:v1:${tenantId}:${String(a.id)}`)) as { date?: unknown };
      date = typeof body.date === "string" ? body.date : null;
    }
    fact.verified.push({ type: a.action_type as VerifiedType, at: Number(a.verified_at), date });
  }
  for (const e of events!.results) {
    facts.get(String(e.case_id))?.escalationTriggers.push(e.event_type === "action_needs_human_review" ? "NEEDS_HUMAN_REVIEW" : String(e.code ?? "UNSPECIFIED"));
  }
  const n = Number(cost!.results[0]?.n ?? 0);
  return { facts: [...facts.values()], costMicroUsd: n === 0 ? null : Number(cost!.results[0]!.total) };
}
