/**
 * Append-only shipment timeline writer. Details carry ids, codes, counts and
 * booleans ONLY: any string that does not look like an identifier or a code is
 * replaced before it reaches D1 (defence in depth against a caller passing a
 * message body, an address or a name).
 */
import type { TimelineEventType } from "../../shared/contracts/domain";
import { GUARD_SQL, guardBinds, type CommitGuard, type SqlCondition } from "./commit-guard";

export type TimelineActor = "system" | "agent" | "customer" | "operator" | "tms";
export type TimelineDetail = Record<string, string | number | boolean | null>;

export interface TimelineEntry {
  tenantId: string;
  shipmentId: string;
  caseId: string | null;
  conversationId: string | null;
  eventType: TimelineEventType;
  actor: TimelineActor;
  detail?: TimelineDetail;
  at: number;
}

const SAFE_STRING = /^[A-Za-z0-9_:.\-]{0,80}$/;

export function sanitizeDetail(d: TimelineDetail = {}): TimelineDetail {
  const out: TimelineDetail = {};
  for (const [k, v] of Object.entries(d)) {
    if (!/^[a-z0-9_]{1,40}$/.test(k)) continue;
    out[k] = typeof v === "string" && !SAFE_STRING.test(v) ? "[redacted]" : v;
  }
  return out;
}

/**
 * No outcome event for this action yet, so each outcome is recorded once whoever gets there first (the turn,
 * recovery, or the later sweep). `action_unknown` is not an outcome: the real one may still follow it.
 */
export function outcomeNotRecorded(a: { id: string; tenantId: string; shipmentId: string }, unresolved = false): SqlCondition {
  return {
    sql: `NOT EXISTS (SELECT 1 FROM shipment_timeline t WHERE t.tenant_id = ? AND t.shipment_id = ? AND t.event_type IN (${OUTCOME_EVENTS_SQL}${unresolved ? ", 'action_unknown'" : ""}) AND json_extract(t.detail_json, '$.action_id') = ?)`,
    binds: [a.tenantId, a.shipmentId, a.id],
  };
}
export const OUTCOME_EVENTS_SQL = "'action_verified', 'action_failed', 'action_needs_human_review', 'policy_denied'";

/** With `guard`, the event is appended only if the batch's fenced head update took effect (commit-guard.ts). */
export function timelineStmt(db: D1Database, e: TimelineEntry, guard?: CommitGuard | SqlCondition): D1PreparedStatement {
  const values = [e.tenantId, e.shipmentId, e.caseId, e.conversationId, e.eventType, e.actor, JSON.stringify(sanitizeDetail(e.detail)), e.at];
  const cols = "INSERT INTO shipment_timeline (tenant_id, shipment_id, case_id, conversation_id, event_type, actor, detail_json, at)";
  if (!guard) return db.prepare(`${cols} VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(...values);
  const on = "sql" in guard ? guard : { sql: GUARD_SQL, binds: guardBinds(guard) };
  return db.prepare(`${cols} SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${on.sql}`).bind(...values, ...on.binds);
}
