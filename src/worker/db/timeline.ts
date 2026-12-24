/**
 * Append-only shipment timeline writer. Details carry ids, codes, counts and
 * booleans ONLY: any string that does not look like an identifier or a code is
 * replaced before it reaches D1 (defence in depth against a caller passing a
 * message body, an address or a name).
 */
import type { TimelineEventType } from "../../shared/contracts/domain";
import { GUARD_SQL, guardBinds, type CommitGuard } from "./commit-guard";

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

/** With `guard`, the event is appended only if the batch's fenced head update took effect (commit-guard.ts). */
export function timelineStmt(db: D1Database, e: TimelineEntry, guard?: CommitGuard): D1PreparedStatement {
  const values = [e.tenantId, e.shipmentId, e.caseId, e.conversationId, e.eventType, e.actor, JSON.stringify(sanitizeDetail(e.detail)), e.at];
  const cols = "INSERT INTO shipment_timeline (tenant_id, shipment_id, case_id, conversation_id, event_type, actor, detail_json, at)";
  if (!guard) return db.prepare(`${cols} VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(...values);
  return db.prepare(`${cols} SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE ${GUARD_SQL}`).bind(...values, ...guardBinds(guard));
}
