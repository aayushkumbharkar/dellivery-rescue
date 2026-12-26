/**
 * When a conversation may be taken over, and where a release puts it (M5.3).
 * The conditions are SQL over the `conversations` row so they are decided inside the same atomic
 * statement as the change: a STOP, an RTO or a closing turn that commits first wins.
 */
import type { ConversationRow } from "../db/conversation-repo";

export type TakeoverBlocker =
  | "CONVERSATION_NOT_FOUND"
  | "OPTED_OUT"
  | "RTO_VERIFIED"
  | "CONVERSATION_CLOSED"
  | "HELD_BY_ANOTHER_OPERATOR";

/** Live conversations, plus the two hand-offs that are waiting for a person. */
export const TAKEABLE_STATES = ["opened", "awaiting_reply", "collecting_fields", "awaiting_confirmation", "executing", "escalated", "needs_ops_review"] as const;
const CLOSING_CODES = ["NDR_CLOSED", "SHIPMENT_RTO", "SHIPMENT_OPTED_OUT", "OPTED_OUT"];

export const SUPPRESSED_SQL = `(EXISTS (SELECT 1 FROM customer_opt_outs o WHERE o.tenant_id = conversations.tenant_id
      AND ((o.scope = 'contact' AND o.brand_id = conversations.brand_id AND o.contact_hmac = conversations.contact_hmac)
        OR (o.scope = 'shipment' AND o.shipment_id = conversations.shipment_id)))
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
  if (!conv) return "CONVERSATION_NOT_FOUND";
  const f = await db
    .prepare(
      `SELECT ${SUPPRESSED_SQL} AS opted, ${RTO_SQL} AS rto, (${NEWER_SQL}) AS newer FROM conversations WHERE tenant_id = ? AND id = ?`,
    )
    .bind(conv.tenant_id, conv.id)
    .first<{ opted: number; rto: number; newer: number }>();
  if (f?.opted || conv.state === "opted_out") return "OPTED_OUT";
  if (f?.rto) return "RTO_VERIFIED";
  if (conv.state === "human_takeover") return conv.takeover_operator_id === operatorId ? null : "HELD_BY_ANOTHER_OPERATOR";
  if (f?.newer || !(TAKEABLE_STATES as readonly string[]).includes(conv.state) || (conv.eligibility_code !== null && CLOSING_CODES.includes(conv.eligibility_code)))
    return "CONVERSATION_CLOSED";
  return null;
}

/**
 * The state a release returns to (suppression is applied on top, inside the UPDATE). The agent gets
 * the conversation back only if nothing finished it meanwhile and it was live when taken over.
 */
export async function releaseTarget(db: D1Database, conv: ConversationRow): Promise<{ state: ConversationRow["state"]; code: string | null }> {
  const f = await db
    .prepare(
      `SELECT c.takeover_prior_state AS prior, n.tms_status AS tms, s.status AS ship, s.rto_verified_at AS rto_at,
         EXISTS (SELECT 1 FROM shipment_actions a WHERE a.tenant_id = c.tenant_id AND a.shipment_id = c.shipment_id AND a.action_type = 'rto' AND a.status = 'verified') AS rto,
         EXISTS (SELECT 1 FROM shipment_actions a WHERE a.tenant_id = c.tenant_id AND a.shipment_id = c.shipment_id AND a.status = 'verified'
           AND ((a.action_type = 'reattempt' AND a.consumed_at IS NULL) OR (a.created_by = 'operator' AND a.verified_at >= c.takeover_at))) AS booked
       FROM conversations c JOIN ndr_cases n ON n.tenant_id = c.tenant_id AND n.id = c.case_id JOIN shipments s ON s.tenant_id = c.tenant_id AND s.id = c.shipment_id
       WHERE c.tenant_id = ? AND c.id = ?`,
    )
    .bind(conv.tenant_id, conv.id)
    .first<{ prior: string | null; tms: string | null; ship: string; rto_at: number | null; rto: number; booked: number }>();
  if (!f) return { state: "escalated", code: null };
  if (f.rto || f.booked) return { state: "verified_closed", code: null };
  if (f.rto_at !== null || f.ship === "RTO_CONFIRMED") return { state: "ineligible", code: "SHIPMENT_RTO" };
  if (f.prior === "needs_ops_review") return { state: "needs_ops_review", code: null };
  // Unknown history is not handed to the agent.
  if (f.prior === "escalated" || f.prior === null) return { state: "escalated", code: null };
  if (f.tms === "closed") return { state: "ineligible", code: "NDR_CLOSED" };
  return { state: "awaiting_reply", code: null };
}
