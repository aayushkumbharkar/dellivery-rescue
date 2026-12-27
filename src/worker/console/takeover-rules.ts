/**
 * When a conversation may be taken over, and where a release puts it (M5.3).
 * The conditions are SQL over the `conversations` row so they are decided inside the same atomic
 * statement as the change: a STOP, an RTO or a closing turn that commits first wins.
 */
import type { ConversationRepository, ConversationRow } from "../db/conversation-repo";
import { OPT_OUT_COVERS_SQL } from "../db/d1-suppression-store";

export type TakeoverBlocker =
  | "CONVERSATION_NOT_FOUND"
  | "OPTED_OUT"
  | "RTO_VERIFIED"
  | "CONVERSATION_CLOSED"
  | "HELD_BY_ANOTHER_OPERATOR";

/** Live conversations, plus the two hand-offs that are waiting for a person. */
export const TAKEABLE_STATES = ["opened", "awaiting_reply", "collecting_fields", "awaiting_confirmation", "executing", "escalated", "needs_ops_review"] as const;
const CLOSING_CODES = ["NDR_CLOSED", "SHIPMENT_RTO", "SHIPMENT_OPTED_OUT", "OPTED_OUT"];

export const SUPPRESSED_SQL = `(EXISTS (SELECT 1 FROM customer_opt_outs o WHERE ${OPT_OUT_COVERS_SQL})
  OR EXISTS (SELECT 1 FROM shipments s WHERE s.tenant_id = conversations.tenant_id AND s.id = conversations.shipment_id AND s.opted_out = 1)
  OR EXISTS (SELECT 1 FROM shipment_actions a WHERE a.tenant_id = conversations.tenant_id AND a.shipment_id = conversations.shipment_id AND a.action_type = 'opt_out' AND a.status = 'verified'))`;

const RTO_SQL = `(EXISTS (SELECT 1 FROM shipments s WHERE s.tenant_id = conversations.tenant_id AND s.id = conversations.shipment_id
      AND (s.rto_verified_at IS NOT NULL OR s.status = 'RTO_CONFIRMED'))
  OR EXISTS (SELECT 1 FROM shipment_actions a WHERE a.tenant_id = conversations.tenant_id AND a.shipment_id = conversations.shipment_id AND a.action_type = 'rto' AND a.status = 'verified'))`;

const stateList = TAKEABLE_STATES.map((s) => `'${s}'`).join(", ");
const codeList = CLOSING_CODES.map((s) => `'${s}'`).join(", ");
/** Only the newest conversation of a case can be live. */
const NEWER_SQL = `EXISTS (SELECT 1 FROM conversations n WHERE n.tenant_id = conversations.tenant_id AND n.case_id = conversations.case_id AND n.rowid > conversations.rowid)`;

export const TAKEABLE_SQL = `state IN (${stateList}) AND (eligibility_code IS NULL OR eligibility_code NOT IN (${codeList}))
  AND NOT ${SUPPRESSED_SQL} AND NOT ${RTO_SQL} AND NOT ${NEWER_SQL}`;

/** Why `conv` cannot be taken over by `operatorId`, or null when it can (or already is, by them). */
export async function takeoverBlocker(db: D1Database, conv: ConversationRow | null, operatorId: string): Promise<TakeoverBlocker | null> {
  return blockerOf(conv, conv ? await factsOf(db, conv.tenant_id, conv.id) : null, operatorId);
}

/** The conversation and what blocks `operatorId` from taking it over, read together. */
export async function takeoverCheck(db: D1Database, repo: ConversationRepository, tenantId: string, id: string, operatorId: string): Promise<{ conv: ConversationRow | null; blocked: TakeoverBlocker | null }> {
  const [conv, facts] = await Promise.all([repo.get(tenantId, id), factsOf(db, tenantId, id)]);
  return { conv, blocked: blockerOf(conv, facts, operatorId) };
}

interface Facts {
  opted: number;
  rto: number;
  newer: number;
}
const factsOf = (db: D1Database, tenantId: string, id: string) =>
  db.prepare(`SELECT ${SUPPRESSED_SQL} AS opted, ${RTO_SQL} AS rto, (${NEWER_SQL}) AS newer FROM conversations WHERE tenant_id = ? AND id = ?`).bind(tenantId, id).first<Facts>();

function blockerOf(conv: ConversationRow | null, f: Facts | null, operatorId: string): TakeoverBlocker | null {
  if (!conv) return "CONVERSATION_NOT_FOUND";
  if (f?.opted || conv.state === "opted_out") return "OPTED_OUT";
  if (f?.rto) return "RTO_VERIFIED";
  if (conv.state === "human_takeover") return conv.takeover_operator_id === operatorId ? null : "HELD_BY_ANOTHER_OPERATOR";
  if (f?.newer || !(TAKEABLE_STATES as readonly string[]).includes(conv.state) || (conv.eligibility_code !== null && CLOSING_CODES.includes(conv.eligibility_code)))
    return "CONVERSATION_CLOSED";
  return null;
}

/** A verified write settled the matter: an RTO, a standing booking, or the holder's own operator write. */
export const SETTLED_SQL = `EXISTS (SELECT 1 FROM shipment_actions a WHERE a.tenant_id = conversations.tenant_id AND a.shipment_id = conversations.shipment_id AND a.status = 'verified'
  AND (a.action_type = 'rto' OR (a.action_type = 'reattempt' AND a.consumed_at IS NULL) OR (a.created_by = 'operator' AND a.verified_at >= conversations.takeover_at)))`;

export const SHIPMENT_RTO_SQL = `EXISTS (SELECT 1 FROM shipments s WHERE s.tenant_id = conversations.tenant_id AND s.id = conversations.shipment_id
  AND (s.rto_verified_at IS NOT NULL OR s.status = 'RTO_CONFIRMED'))`;

/**
 * Where a release goes when nothing has settled the conversation. Suppression, SETTLED_SQL and
 * SHIPMENT_RTO_SQL are applied on top, inside the UPDATE. The agent gets the conversation back only
 * if it was live when taken over.
 */
export async function releaseTarget(db: D1Database, conv: Pick<ConversationRow, "tenant_id" | "id">): Promise<{ state: ConversationRow["state"]; code: string | null }> {
  const f = await db
    .prepare(
      `SELECT c.takeover_prior_state AS prior, n.tms_status AS tms,
         EXISTS (SELECT 1 FROM shipment_actions a WHERE a.tenant_id = c.tenant_id AND a.shipment_id = c.shipment_id AND a.created_by = 'operator'
           AND a.status = 'needs_human_review' AND a.created_at >= c.takeover_at) AS unresolved
       FROM conversations c JOIN ndr_cases n ON n.tenant_id = c.tenant_id AND n.id = c.case_id
       WHERE c.tenant_id = ? AND c.id = ?`,
    )
    .bind(conv.tenant_id, conv.id)
    .first<{ prior: string | null; tms: string | null; unresolved: number }>();
  // The holder's own write has an unknown outcome: a person has to settle it, not the agent.
  if (f?.prior === "needs_ops_review" || f?.unresolved) return { state: "needs_ops_review", code: null };
  // Unknown history is not handed to the agent.
  if (!f || f.prior === "escalated" || f.prior === null) return { state: "escalated", code: null };
  if (f.tms === "closed") return { state: "ineligible", code: "NDR_CLOSED" };
  return { state: "awaiting_reply", code: null };
}
