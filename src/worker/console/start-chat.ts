/**
 * Starts (or finds) the customer chat of one case, for an operator who will share its link (M3.1, M5).
 * The opener, eligibility and suppression rules are the ones of every conversation start
 * (`startConversation`); this adds only who may ask, which credential is used and when a link is refused.
 */
import { startConversation, type ServiceDeps } from "../conversations/service";
import { auditStmt, getCase } from "../db/console-repo";
import { ConversationRepository } from "../db/conversation-repo";
import type { AppEnv } from "../env";
import { credentialStore } from "../tms/client-factory";
import type { Operator } from "./auth";
import { takeoverBlocker } from "./takeover-rules";

export type StartChatResult = { ok: true; conversationId: string; started: boolean } | { ok: false; status: 404 | 409 | 503; code: string };

const no = (status: 404 | 409 | 503, code: string): StartChatResult => ({ ok: false, status, code });

export async function startCaseChat(env: AppEnv, deps: ServiceDeps, op: Operator, caseId: string): Promise<StartChatResult> {
  const t = op.tenantId;
  const kase = await getCase(env.DB, t, caseId);
  if (!kase) return no(404, "CASE_NOT_FOUND");
  const repo = new ConversationRepository(env.DB, env.DATA_ENCRYPTION_KEY!);

  /** A link is given only for a chat the customer can still use. Who holds it does not matter. */
  const shareable = async (conversationId: string, started: boolean): Promise<StartChatResult> => {
    const conv = await repo.get(t, conversationId);
    const blocked = await takeoverBlocker(env.DB, conv, op.id);
    if (blocked && blocked !== "HELD_BY_ANOTHER_OPERATOR") return no(409, blocked);
    // Nothing was sent to this customer and the agent will not answer: a person must take it over first.
    if (conv!.state === "needs_ops_review") return no(409, "CHAT_NEEDS_REVIEW");
    return { ok: true, conversationId, started };
  };

  const existing = await repo.latestForCase(t, caseId);
  if (existing) return shareable(existing.id, false);

  const now = deps.clock.now();
  const apiKey = await credentialStore(env).getKey(t, now);
  if (!apiKey) return no(503, "CREDENTIAL_UNAVAILABLE");
  const tenant = (await env.DB.prepare("SELECT kind FROM tenants WHERE id = ?").bind(t).first<{ kind: "production" | "evaluator" }>())!;
  // Audit first: a chat that cannot be recorded is not started.
  await auditStmt(env.DB, { tenantId: t, actorId: op.id, action: "console.chat_started", targetType: "case", targetId: caseId, detail: {}, at: now }).run();
  const res = await startConversation(env, deps, { tenantId: t, tenantKind: tenant.kind, apiKey, awb: kase.awb, channel: "chat", expectCaseId: caseId });
  if (res.kind === "error") {
    if (res.code === "TMS_UNAUTHORIZED") return no(503, "CREDENTIAL_UNAVAILABLE");
    return no(res.code === "NDR_NOT_FOUND" || res.status === 409 ? 409 : 503, res.code);
  }
  return shareable(res.conversationId, !res.resumed);
}
