/**
 * An operator's message to the customer during a takeover (M5.3/M5.4). It is committed as ONE fenced
 * D1 batch whose head re-checks, atomically, that this operator still holds the conversation, that
 * no suppression exists (M6.4) and that the request id is unused. It is persisted in the
 * conversation; no channel delivery is made or claimed.
 */
import { detectLanguage } from "../../domain/conversation/language";
import { ConversationRepository } from "../db/conversation-repo";
import { auditByRequest, auditStmt, UNUSED_REQUEST_SQL } from "../db/console-repo";
import { GUARD_SQL, guardBinds } from "../db/commit-guard";
import { safeToRepeat } from "../db/read-retry";
import { sanitizeDetail } from "../db/timeline";
import type { ServiceDeps } from "../conversations/service";
import { isBase64Key32, type AppEnv } from "../env";
import type { Admit } from "./guest-limits";
import { promisesForbiddenOffer } from "./output-guard";
import { HELD_SQL } from "../db/d1-contact-preferences";
import { SUPPRESSED_SQL } from "./takeover-rules";

export type SendResult =
  | { ok: true; messageId: string }
  | { ok: false; code: "CONVERSATION_NOT_FOUND" | "NOT_TAKEN_OVER" | "FORBIDDEN_PROMISE" | "OPTED_OUT" | "CONTACT_HOLD" | "DUPLICATE_REQUEST" | "CONVERSATION_BUSY" | "CONFIG_INVALID" };

const ACTION = "console.message_sent";

export async function operatorSend(env: AppEnv, deps: ServiceDeps, tenantId: string, conversationId: string, operatorId: string, text: string, requestId: string, admit?: Admit): Promise<SendResult> {
  if (!isBase64Key32(env.DATA_ENCRYPTION_KEY)) return { ok: false, code: "CONFIG_INVALID" };
  const repo = new ConversationRepository(env.DB, env.DATA_ENCRYPTION_KEY!);
  /** A repeated request id answers with what was stored, for the same operator and text only. */
  const replay = async (): Promise<SendResult | null> => {
    const seen = await auditByRequest(env.DB, tenantId, ACTION, conversationId, requestId);
    if (!seen) return null;
    const stored = (await repo.listMessages(tenantId, conversationId)).find((m) => m.id === seen.detail.message_id);
    return seen.actorId === operatorId && stored?.text === text ? { ok: true, messageId: stored.id } : { ok: false, code: "DUPLICATE_REQUEST" };
  };
  const [first, earlier] = await Promise.all([repo.get(tenantId, conversationId), replay()]);
  if (!first) return { ok: false, code: "CONVERSATION_NOT_FOUND" };
  if (earlier) return earlier;
  if (first.state !== "human_takeover" || first.takeover_operator_id !== operatorId) return { ok: false, code: "NOT_TAKEN_OVER" };
  if (promisesForbiddenOffer(text)) return { ok: false, code: "FORBIDDEN_PROMISE" };

  const wall = () => deps.wallClock?.now() ?? Date.now();
  let lease = null;
  for (let i = 0; i < 40 && !lease; i++) {
    // A try that D1 stored but answered with an error leaves a lease nobody holds: busy until it expires.
    lease = await safeToRepeat(() => repo.acquireLease(tenantId, conversationId, `op_${crypto.randomUUID()}`, wall(), 30_000));
    if (!lease) await new Promise((r) => setTimeout(r, 50));
  }
  if (!lease) return { ok: false, code: "CONVERSATION_BUSY" };
  try {
    const permit = await admit?.();
    const conv = (await repo.get(tenantId, conversationId))!;
    const now = deps.clock.now();
    const request = [tenantId, ACTION, conversationId, requestId];
    const head = repo.fencedHeadStmt(conv, lease, wall(), "last_outbound_at = ?, updated_at = ?", [now, now], {
      where: `state = 'human_takeover' AND takeover_operator_id = ? AND NOT ${SUPPRESSED_SQL} AND NOT ${HELD_SQL} AND ${UNUSED_REQUEST_SQL}`,
      binds: [operatorId, now, ...request],
    });
    const msg = await repo.messageStmt(tenantId, conversationId, { direction: "outbound", sender: "operator", text, masked: null, language: detectLanguage(text), at: now }, head.guard);
    const guard = { sql: GUARD_SQL, binds: guardBinds(head.guard) };
    const stmts = [
      head.stmt,
      msg.stmt,
      env.DB.prepare(
        `INSERT INTO shipment_timeline (tenant_id, shipment_id, case_id, conversation_id, event_type, actor, detail_json, at)
         SELECT ?, ?, ?, ?, 'message_outbound', 'operator', ?, ? WHERE ${GUARD_SQL}`,
      ).bind(tenantId, conv.shipment_id, conv.case_id, conversationId, JSON.stringify(sanitizeDetail({ message_id: msg.id, operator_id: operatorId })), now, ...guard.binds),
      auditStmt(env.DB, { tenantId, actorId: operatorId, action: ACTION, targetType: "conversation", targetId: conversationId, detail: { request_id: requestId, message_id: msg.id }, at: now }, guard),
    ];
    // Before a repeat, look for the message: the guard above also holds for a second run of a try that was stored.
    let repeated = false;
    const res = await safeToRepeat(
      async () => (repeated && (await replay())) || env.DB.batch(stmts),
      () => (repeated = true),
    );
    if (!Array.isArray(res)) return res;
    if ((res[0]?.meta.changes ?? 0) > 0) return { ok: true, messageId: msg.id };
    await permit?.refund(); // nothing was stored
    // Refused by the head: name why, from current state. A concurrent twin may have stored it.
    const twin = await replay();
    if (twin) return twin;
    const opted = await env.DB.prepare(`SELECT ${SUPPRESSED_SQL} AS hit, state = 'human_takeover' AND takeover_operator_id = ? AND ${HELD_SQL} AS held FROM conversations WHERE tenant_id = ? AND id = ?`).bind(operatorId, now, tenantId, conversationId).first<{ hit: number; held: number }>();
    return { ok: false, code: opted?.hit ? "OPTED_OUT" : opted?.held ? "CONTACT_HOLD" : "NOT_TAKEN_OVER" };
  } finally {
    await safeToRepeat(() => repo.releaseLease(lease)).catch(() => undefined);
  }
}
