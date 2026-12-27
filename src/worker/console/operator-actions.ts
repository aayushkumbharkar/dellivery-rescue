/**
 * Operator-initiated shipment writes (M5.4). Same path as the agent: brand policy, pincode
 * serviceability, then ActionExecutor (per-AWB claim, fresh read, write guards, idempotency key,
 * verification). Nothing here writes to the TMS any other way.
 *
 * Stricter than the agent path where a person is involved:
 *  - the agent must first be taken off a live conversation (opt-out excepted);
 *  - no recovery write after an opt-out (CLAUDE.md invariant 3), re-checked at the moment of writing;
 *  - RTO needs an explicit confirmation;
 *  - no operator free text reaches the TMS note / reason fields.
 */
import { z } from "zod";
import { ActionExecutor, type ExecuteResult } from "../../domain/ledger/executor";
import { resolveOptOutScope } from "../../domain/optout/scope";
import { encryptField, hmacSha256Hex } from "../../domain/privacy/crypto";
import { SlotSchema } from "../../shared/contracts/tms";
import type { TmsPort } from "../../tms/port";
import { loadActiveBrandConfig } from "../db/brand-config-repo";
import { auditByRequest, auditStmt, getCase, UNUSED_REQUEST_SQL, type CaseDetailRow } from "../db/console-repo";
import { ConversationRepository } from "../db/conversation-repo";
import { D1ActionLedger } from "../db/d1-action-ledger";
import { D1SuppressionStore } from "../db/d1-suppression-store";
import { timelineStmt } from "../db/timeline";
import type { ServiceDeps } from "../conversations/service";
import { evalApiEnabled, isBase64Key32, type AppEnv } from "../env";
import { credentialStore, tmsClientForKey } from "../tms/client-factory";
import type { Operator } from "./auth";

const RTO_REASONS = { not_ordered: "Customer says not ordered", not_wanted: "Customer no longer wants the order", unreachable: "Customer unreachable after follow-up" } as const;

export const OperatorActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reattempt"), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), slot: SlotSchema }).strict(),
  z.object({ type: z.literal("address_update"), line1: z.string().trim().min(1).max(200), landmark: z.string().trim().min(1).max(200), city: z.string().trim().min(1).max(100), pincode: z.string().regex(/^\d{6}$/) }).strict(),
  z.object({ type: z.literal("payment_mode") }).strict(),
  z.object({ type: z.literal("rto"), reason: z.enum(["not_ordered", "not_wanted", "unreachable"]), confirm: z.literal(true) }).strict(),
  z.object({ type: z.literal("opt_out") }).strict(),
]);
export type OperatorAction = z.infer<typeof OperatorActionSchema>;

export type ActionResponse =
  | { ok: true; result: ExecuteResult }
  | { ok: false; status: 404 | 409 | 422 | 503; code: string };

const ACTION = "console.action_requested";
const COMPLETED = "console.action_completed";
const AGENT_STATES = new Set(["opened", "awaiting_reply", "collecting_fields", "awaiting_confirmation", "executing"]);

const payloadOf = (a: OperatorAction): Record<string, unknown> => {
  switch (a.type) {
    case "reattempt":
      return { date: a.date, slot: a.slot, note: "Booked by operator" };
    case "address_update":
      return { line1: a.line1, landmark: a.landmark, city: a.city, pincode: a.pincode };
    case "payment_mode":
      return { mode: "prepaid" };
    case "rto":
      return { reason: RTO_REASONS[a.reason] };
    case "opt_out":
      return {};
  }
};

export async function operatorAction(env: AppEnv, deps: ServiceDeps, op: Operator, caseId: string, action: OperatorAction, requestId: string): Promise<ActionResponse> {
  const fail = (status: 404 | 409 | 422 | 503, code: string): ActionResponse => ({ ok: false, status, code });
  if (!isBase64Key32(env.DATA_ENCRYPTION_KEY)) return fail(503, "CONFIG_INVALID");
  const tenantId = op.tenantId;
  const c = await getCase(env.DB, tenantId, caseId);
  if (!c) return fail(404, "CASE_NOT_FOUND");
  // A repeated request id replays the stored outcome: same operator and same action only. The
  // fingerprint is keyed because an address is part of the action.
  const fingerprint = await hmacSha256Hex(env.IDENTITY_HMAC_KEY!, `console-request:v1|${tenantId}|${JSON.stringify(action)}`);
  const seen = await auditByRequest(env.DB, tenantId, ACTION, caseId, requestId);
  if (seen) {
    const done = seen.actorId === op.id && seen.detail.fingerprint === fingerprint ? await auditByRequest(env.DB, tenantId, COMPLETED, caseId, requestId) : null;
    // No completion row: still running, or it failed part-way. Nothing is claimed either way.
    return done ? { ok: true, result: storedResult(done.detail) } : fail(409, "DUPLICATE_REQUEST");
  }
  const repo = new ConversationRepository(env.DB, env.DATA_ENCRYPTION_KEY!);
  const conv = await repo.latestForCase(tenantId, caseId);
  const isOptOut = action.type === "opt_out";
  const contactHmac = conv?.contact_hmac ?? c.phone_hmac ?? "";
  // M6.4: an opt-out must hold even if the TMS call fails, so it has to be recordable locally first.
  if (isOptOut && !contactHmac && resolveOptOutScope({ tenantKind: op.tenantKind, evalApiEnabled: evalApiEnabled(env) }) === "contact") return fail(422, "NO_CONTACT_IDENTITY");
  const suppression = new D1SuppressionStore(env.DB, deps.clock);
  const suppressed = async () =>
    (await suppression.isSuppressed({ tenantId, brandId: c.brand_id, contactHmac, shipmentId: c.shipment_id })) ||
    (await new D1ActionLedger(env.DB, env.DATA_ENCRYPTION_KEY!).localState(tenantId, c.shipment_id)).verifiedOptOut;

  if (!isOptOut) {
    // The write is on the shipment, so every case of it counts, not just the one on screen.
    const newer = await env.DB.prepare("SELECT 1 AS hit FROM ndr_cases WHERE tenant_id = ? AND shipment_id = ? AND attempt_no > ? LIMIT 1").bind(tenantId, c.shipment_id, c.attempt_no).first();
    if (newer) return fail(409, "CASE_SUPERSEDED");
    const chats = (await env.DB.prepare("SELECT state, takeover_operator_id AS holder FROM conversations WHERE tenant_id = ? AND shipment_id = ?").bind(tenantId, c.shipment_id).all<{ state: string; holder: string | null }>()).results;
    if (chats.some((v) => AGENT_STATES.has(v.state))) return fail(409, "TAKEOVER_REQUIRED");
    if (chats.some((v) => v.state === "human_takeover" && v.holder !== op.id)) return fail(409, "HELD_BY_ANOTHER_OPERATOR");
    if (c.opted_out || conv?.state === "opted_out" || (await suppressed())) return fail(409, "OPTED_OUT");
    const config = await loadActiveBrandConfig(env.DB, tenantId, c.brand_id);
    if (!config.enabledActions[action.type]) return fail(422, "ACTION_DISABLED");
  }

  const now = deps.clock.now();
  const key = conv?.credential_id ? await credentialStore(env).getKeyById(tenantId, conv.credential_id, now) : await credentialStore(env).getKey(tenantId, now);
  const client = key ? await tmsClientForKey(env, key, "interactive", deps) : null;
  // An opt-out is recorded locally below even when the TMS cannot be told.
  if (!client && !isOptOut) return fail(503, "CREDENTIAL_UNAVAILABLE");

  if (client && action.type === "address_update") {
    const svc = await client.getPincode(action.pincode);
    if (svc.kind !== "ok") return fail(503, "SERVICEABILITY_UNKNOWN");
    if (!svc.value.valid || !svc.value.serviceable) return fail(422, "NOT_SERVICEABLE");
  }

  // Claim the request id: a double click or a retried request executes once.
  const claim = await auditStmt(
    env.DB,
    { tenantId, actorId: op.id, action: ACTION, targetType: "case", targetId: caseId, detail: { request_id: requestId, action_type: action.type, fingerprint }, at: now },
    { sql: UNUSED_REQUEST_SQL, binds: [tenantId, ACTION, caseId, requestId] },
  ).run();
  if ((claim.meta.changes ?? 0) === 0) return fail(409, "DUPLICATE_REQUEST");

  const tl = (eventType: Parameters<typeof timelineStmt>[1]["eventType"], detail: Record<string, string | boolean | null>) =>
    timelineStmt(env.DB, { tenantId, shipmentId: c.shipment_id, caseId, conversationId: conv?.id ?? null, eventType, actor: "operator", detail, at: deps.clock.now() });

  if (isOptOut) await recordOptOut(env, deps, op, c, conv?.id ?? null, contactHmac, tl);
  if (!client) return fail(503, "OPT_OUT_LOCAL_ONLY");

  // The TMS does not enforce its own opt-out flag, and it can be newer than our copy.
  let tmsOptedOut = false;
  const port: TmsPort = {
    getShipment: async (awb) => {
      const s = await client.getShipment(awb);
      if (s.kind === "ok") tmsOptedOut = s.value.opted_out;
      return s;
    },
    getPincode: (pin) => client.getPincode(pin),
    // A STOP that lands after the check above still wins over a recovery write.
    write: async (type, awb, body, idem) => (type !== "opt_out" && (tmsOptedOut || (await suppressed())) ? { kind: "rejected", status: 409, code: "OPTED_OUT" } : client.write(type, awb, body, idem)),
  };
  const result = await new ActionExecutor(port, new D1ActionLedger(env.DB, env.DATA_ENCRYPTION_KEY!), deps.clock).execute({
    tenantId,
    shipmentId: c.shipment_id,
    awb: c.awb,
    caseId,
    actionType: action.type,
    payload: payloadOf(action),
    createdBy: "operator",
  });
  const completed = auditStmt(env.DB, {
    tenantId,
    actorId: op.id,
    action: COMPLETED,
    targetType: "case",
    targetId: caseId,
    detail: { request_id: requestId, action_type: result.actionType, outcome: result.outcome, code: result.code ?? null, action_id: result.actionId ?? null, reconciled: result.reconciled ?? false },
    at: deps.clock.now(),
  });
  await recordResult(env, deps, tenantId, c, action, result, tl, completed);
  return { ok: true, result };
}

/** The stored outcome of an earlier request. The payment link is not stored, so it is not replayed. */
function storedResult(d: Record<string, unknown>): ExecuteResult {
  return {
    outcome: d.outcome as ExecuteResult["outcome"],
    actionType: d.action_type as ExecuteResult["actionType"],
    reconciled: d.reconciled === true,
    ...(typeof d.code === "string" ? { code: d.code } : {}),
    ...(typeof d.action_id === "string" ? { actionId: d.action_id } : {}),
  };
}

type Tl = (eventType: Parameters<typeof timelineStmt>[1]["eventType"], detail: Record<string, string | boolean | null>) => D1PreparedStatement;

/** Local suppression FIRST (M6.4); it holds even if the TMS call then fails. Live conversations end. */
async function recordOptOut(env: AppEnv, deps: ServiceDeps, op: Operator, c: CaseDetailRow, conversationId: string | null, contactHmac: string, tl: Tl): Promise<void> {
  const scope = resolveOptOutScope({ tenantKind: op.tenantKind, evalApiEnabled: evalApiEnabled(env) });
  // operatorAction has already refused a contact scope with no contact identity.
  await new D1SuppressionStore(env.DB, deps.clock).record({ tenantId: op.tenantId, brandId: c.brand_id, scope, contactHmac, shipmentId: c.shipment_id, source: "operator" });
  const now = deps.clock.now();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE conversations SET state = 'opted_out', reminder_status = CASE WHEN reminder_status = 'scheduled' THEN 'cancelled' ELSE reminder_status END,
         version = version + 1, lease_owner = NULL, lease_expires_at = NULL, lease_fence = lease_fence + 1, updated_at = ?
       WHERE tenant_id = ? AND shipment_id = ? AND state IN ('opened', 'awaiting_reply', 'collecting_fields', 'awaiting_confirmation', 'executing')`,
    ).bind(now, op.tenantId, c.shipment_id),
    env.DB.prepare("UPDATE reminder_jobs SET status = 'suppressed', updated_at = ? WHERE tenant_id = ? AND conversation_id = ? AND status = 'scheduled'").bind(now, op.tenantId, conversationId ?? ""),
    env.DB.prepare("UPDATE ndr_cases SET status = 'closed', outcome = 'opt_out', updated_at = ? WHERE tenant_id = ? AND id = ?").bind(now, op.tenantId, c.id),
    tl("opt_out_recorded", { scope, source: "operator", operator_id: op.id }),
  ]);
}

/** Timeline for the outcome and, only when VERIFIED, the local mirror of the shipment and case. */
async function recordResult(env: AppEnv, deps: ServiceDeps, tenantId: string, c: CaseDetailRow, action: OperatorAction, r: ExecuteResult, tl: Tl, completed: D1PreparedStatement): Promise<void> {
  if (r.outcome === "noop") {
    await completed.run();
    return;
  }
  const now = deps.clock.now();
  const eventType = r.outcome === "verified" ? "action_verified" : r.outcome === "needs_human_review" ? "action_needs_human_review" : r.outcome === "failed" ? "action_failed" : "policy_denied";
  const stmts = [completed, tl(eventType, { action_id: r.actionId ?? null, action_type: r.actionType, outcome: r.outcome, code: r.code ?? null, reconciled: r.reconciled ?? false })];
  const run = (sql: string, ...b: unknown[]) => stmts.push(env.DB.prepare(sql).bind(...b));
  if (r.outcome === "verified") {
    const ship = (set: string, ...b: unknown[]) => run(`UPDATE shipments SET ${set}, updated_at = ? WHERE tenant_id = ? AND id = ?`, ...b, now, tenantId, c.shipment_id);
    if (action.type === "reattempt") ship("status = 'REATTEMPT_SCHEDULED', next_attempt_date = ?, next_attempt_slot = ?", action.date, action.slot);
    else if (action.type === "rto") ship("status = 'RTO_CONFIRMED', rto_verified_at = COALESCE(rto_verified_at, ?), next_attempt_date = NULL, next_attempt_slot = NULL", now);
    else if (action.type === "payment_mode") ship("payment_mode = 'PREPAID_PENDING'");
    else if (action.type === "opt_out") ship("opted_out = 1");
    else if (action.type === "address_update") {
      // The same shape and binding the ingestor writes.
      const { line1, landmark, city, pincode } = action;
      ship("address_ct = ?", await encryptField(env.DATA_ENCRYPTION_KEY!, JSON.stringify({ line1, landmark, city, pincode }), `shipment.address:${tenantId}:${c.shipment_id}`));
    }
    if (action.type !== "opt_out") {
      run("UPDATE ndr_cases SET status = 'resolved', outcome = ?, updated_at = ? WHERE tenant_id = ? AND id = ?", action.type === "reattempt" ? "reattempt_scheduled" : action.type, now, tenantId, c.id);
    }
  } else if (r.outcome === "needs_human_review" && action.type !== "opt_out") {
    run("UPDATE ndr_cases SET status = 'needs_ops_review', updated_at = ? WHERE tenant_id = ? AND id = ?", now, tenantId, c.id);
  }
  await env.DB.batch(stmts);
}
