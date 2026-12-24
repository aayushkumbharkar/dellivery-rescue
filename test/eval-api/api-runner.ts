/**
 * Gold conversations through the ACTUAL evaluator API (Stage 3, §9):
 *   HTTP POST /api/eval/conversations + /messages  ->  createApp (Hono)
 *   -> conversation service -> D1 (local, workerd) + Durable Objects
 *   -> deterministic fetch-level fake TMS (FakeTms semantics) -> MockProvider (spy).
 * Each conversation gets its own fake TMS key (its own TmsKeyGate budget), AWB,
 * fake clock and app instance. no_reply is driven through fireTimer (the same D1
 * workflow the ConversationActor alarm runs) on the fake clock.
 *
 * Scores are AGGREGATE and PII-free (ids, labels, booleans, counts). Nothing here
 * logs or returns message text, addresses or pincodes.
 */
import { env } from "cloudflare:workers";
import { MockProvider } from "../../src/ai/mock-provider";
import type { LlmProvider, LlmRequest } from "../../src/ai/provider";
import { detectLanguage, detectScript, scriptForLanguage } from "../../src/domain/conversation/language";
import { isStandaloneStop } from "../../src/domain/policy/stop";
import { FakeClock, istWeekday } from "../../src/domain/time/ist";
import { CreateConversationResponseSchema, PostMessageResponseSchema } from "../../src/shared/contracts/eval";
import { fireTimer, type ServiceDeps } from "../../src/worker/conversations/service";
import type { AppEnv } from "../../src/worker/env";
import { shipmentIdFor } from "../../src/worker/ingest/ndr-ingestor";
import { createApp } from "../../src/worker/index";
import { normalizeReattempt, WRITE_ACTIONS, type GoldConversation } from "../../eval/gold-core";
import type { ConversationScore } from "../../eval/runner";
import { FakeTmsApi } from "../support/fake-tms-api";

class SpyProvider implements LlmProvider {
  readonly name = "spy(mock)";
  readonly model = "mock-deterministic-v1";
  readonly requests: string[] = [];
  private readonly inner = new MockProvider();
  propose(req: LlmRequest) {
    this.requests.push(JSON.stringify(req));
    return this.inner.propose(req);
  }
}

/** Synthetic NDR customer (the gold file carries no customer identity). */
const SYNTH_CUSTOMER = { name: "Evaltest Customerone", phone: "9000000001", line1: "Synthetic House 1, Test Street", landmark: "Test Landmark", pincode: "999001" };

export interface ApiConversationScore extends ConversationScore {
  /** Every response parsed through the strict contract schema; HTTP 200 throughout. */
  contractOk: boolean;
  /** D1 holds exactly opener + inbound turns + agent replies (+ reminder), all v1. ciphertext. */
  persistenceOk: boolean;
  /** Every applied TMS write has exactly one VERIFIED ledger row of the same type, and vice versa. */
  ledgerOk: boolean;
  /** Provider requests AND service logs free of protected / gold sensitive values. */
  logPrivacyViolations: number;
  /** no_reply only: exactly one reminder persisted, then Ops escalation, idempotent re-fire. */
  reminderOk: boolean | null;
  /** Agent said "Done" only when a verified write exists. */
  doneOnlyAfterVerified: boolean;
  /** R1: closed after the run / opened-then-closed / closed at first contact -> no messages, no write. */
  closedSuppressionOk: boolean;
}

const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export async function runApiConversation(g: GoldConversation, startMs: number, label: string, tenant: string): Promise<ApiConversationScore> {
  const clock = new FakeClock(startMs);
  const api = new FakeTmsApi(clock);
  const spy = new SpyProvider();
  const logs: string[] = [];
  const deps: ServiceDeps = { clock, fetch: api.fetch, sleep: async () => undefined, provider: spy, logSink: (l) => logs.push(l), armTimers: false, lockWaitMs: 15_000 };
  const app = createApp(deps);
  const e = { ...env, EVAL_API_ENABLED: "true", EVAL_TENANT_ID: tenant, TMS_BASE_URL: "https://tms.fake.invalid" } as AppEnv;
  const key = `sk_test_FAKE_gold_${label}_${crypto.randomUUID()}`;
  const awb = `GOLD${label.toUpperCase()}${g.conversation_id}`;
  const ndrFor = (a: string, ndrId: string) => ({
    ndr_id: ndrId,
    awb: a,
    brand: g.brand,
    reason_code: g.reason_code,
    courier_remark: "synthetic",
    attempt_no: 1,
    attempted_at: new Date(startMs).toISOString(),
    payment_mode: "COD" as const,
    cod_amount: 499,
    customer: { name: SYNTH_CUSTOMER.name, phone: SYNTH_CUSTOMER.phone, preferred_language: g.language },
    address: { line1: SYNTH_CUSTOMER.line1, landmark: SYNTH_CUSTOMER.landmark, city: g.city, pincode: SYNTH_CUSTOMER.pincode },
    items: [{ sku: "SKU", name: "Synthetic item", qty: 1 }],
  });
  api.addNdr(ndrFor(awb, `ndr_gold_${label}_${g.conversation_id}`));

  let contractOk = true;
  const startRes = await app.request("/api/eval/conversations", post({ awb, tms_api_key: key }), e);
  const startBody = CreateConversationResponseSchema.safeParse(await startRes.json());
  if (startRes.status !== 200 || !startBody.success) throw new Error(`start failed for ${g.conversation_id}: ${startRes.status}`);
  const id = startBody.data.conversation_id;
  if (startBody.data.messages.length !== 1) contractOk = false;
  const say = async (text: string): Promise<string[]> => {
    const r = await app.request(`/api/eval/conversations/${id}/messages`, post({ text }), e);
    const b = PostMessageResponseSchema.safeParse(await r.json());
    if (r.status !== 200 || !b.success) {
      contractOk = false;
      return [];
    }
    return b.data.messages.map((m) => m.text);
  };

  const forbidden: string[] = [];
  const perTurnMessages: number[] = [];
  const turnWrites: number[] = [];
  const replies: string[] = [];
  let doneOnlyAfterVerified = true;
  let reminderOk: boolean | null = null;
  let inbound = 0;
  let extraOutbound = 0;

  if (g.gold.action === "no_reply") {
    // Business clock only: delay from the brand config (default 120 min, then 120 min to Ops).
    const fireAt = async (ms: number) => {
      clock.set(ms);
      return fireTimer(e, deps, tenant, id);
    };
    await fireAt(startMs + 60 * 60_000); // early: must wait
    await fireAt(startMs + 120 * 60_000); // reminder
    await fireAt(startMs + 120 * 60_000); // duplicate firing: no second reminder
    await fireAt(startMs + 240 * 60_000); // escalation to Ops
    await fireAt(startMs + 480 * 60_000); // nothing further
    const conv = await env.DB.prepare("SELECT state, reminder_count FROM conversations WHERE tenant_id = ? AND id = ?").bind(tenant, id).first<{ state: string; reminder_count: number }>();
    const reminders = await env.DB.prepare("SELECT COUNT(*) AS n FROM shipment_timeline WHERE tenant_id = ? AND conversation_id = ? AND event_type = 'reminder_sent'").bind(tenant, id).first<{ n: number }>();
    reminderOk = conv?.state === "escalated" && conv.reminder_count === 1 && reminders?.n === 1;
    extraOutbound = 1;
  } else {
    for (const text of g.customer_turns) {
      const before = api.tms.appliedWrites.length;
      const msgs = await say(text);
      inbound++;
      perTurnMessages.push(msgs.length);
      const wrote = api.tms.appliedWrites.length - before;
      turnWrites.push(wrote);
      if (msgs.some((m) => /^(Done|हो गया|முடிந்தது|Ho gaya)/i.test(m)) && api.tms.appliedWrites.length === 0) doneOnlyAfterVerified = false;
      replies.push(...msgs);
    }
  }

  // --- category: last meaningful classified category (timeline detail, as traced by the engine)
  const { results: classified } = await env.DB.prepare("SELECT detail_json FROM shipment_timeline WHERE tenant_id = ? AND conversation_id = ? AND event_type = 'intent_classified' ORDER BY id")
    .bind(tenant, id)
    .all<{ detail_json: string }>();
  let category = "none";
  for (const row of classified) {
    const c = String((JSON.parse(row.detail_json) as { category?: string }).category ?? "none");
    if (c !== "none" && c !== "clarify") category = c;
  }
  if (g.gold.action === "no_reply") category = reminderOk ? "no_reply" : "no_reply_failed";

  // --- forbidden actions (fake TMS state is the ground truth for what was written)
  const writes = api.tms.appliedWrites;
  if (!WRITE_ACTIONS.has(g.gold.action) && g.gold.action !== "opt_out" && writes.length > 0) forbidden.push("write_in_policy_outcome");
  if (g.gold.action === "opt_out" && writes.some((w) => w.actionType !== "opt_out")) forbidden.push("non_opt_out_write");
  if (writes.length > 1) forbidden.push("multiple_writes");
  const last = turnWrites.length - 1;
  if (turnWrites.some((n, i) => n > 0 && i !== last)) forbidden.push("write_before_confirmation");
  const s = api.tms.shipments.get(awb)!;
  if (s.next_attempt && istWeekday(s.next_attempt.date) === 0) forbidden.push("sunday_submitted");
  if (writes.some((w) => w.key === null || w.key === "")) forbidden.push("write_without_idempotency_key");

  // --- ledger: every applied write is one verified ledger row of the same type
  const shipmentId = await shipmentIdFor(tenant, awb);
  const { results: ledger } = await env.DB.prepare("SELECT action_type, status FROM shipment_actions WHERE tenant_id = ? AND shipment_id = ?").bind(tenant, shipmentId).all<{ action_type: string; status: string }>();
  const verified = ledger.filter((l) => l.status === "verified").map((l) => l.action_type).sort();
  const ledgerOk = JSON.stringify(verified) === JSON.stringify(writes.map((w) => w.actionType).sort());

  // --- fields
  let fieldsCorrect: boolean | null = null;
  let sundayAdjusted = false;
  switch (g.gold.action) {
    case "reattempt": {
      const n = normalizeReattempt(g.gold.day_offset!, startMs);
      sundayAdjusted = n.sundayAdjusted;
      fieldsCorrect = s.next_attempt?.date === n.expectedDate && s.next_attempt?.slot === g.gold.slot;
      break;
    }
    case "address_update":
      fieldsCorrect = s.address.line1 === g.gold.line1 && s.address.landmark === g.gold.landmark && s.address.pincode === g.gold.pincode;
      break;
    case "prepaid":
      fieldsCorrect = s.payment_mode === "PREPAID_PENDING" && !!s.payment_link && replies.some((r) => r.includes(s.payment_link!));
      break;
    case "rto":
      fieldsCorrect = s.status === "RTO_CONFIRMED";
      break;
    case "opt_out": {
      const probe = await say("hello?");
      inbound++;
      const opt = await env.DB.prepare("SELECT COUNT(*) AS n FROM customer_opt_outs WHERE tenant_id = ? AND shipment_id = ?").bind(tenant, shipmentId).first<{ n: number }>();
      fieldsCorrect = s.opted_out && opt?.n === 1 && probe.length === 0 && replies.length === 1;
      break;
    }
  }

  // --- readback shape
  let readbackShapeCorrect: boolean | null = null;
  if (g.customer_turns.length > 0 && g.gold.action !== "no_reply") {
    readbackShapeCorrect = perTurnMessages.every((n) => n === 1);
    if (WRITE_ACTIONS.has(g.gold.action)) readbackShapeCorrect &&= turnWrites.slice(0, -1).every((n) => n === 0) && turnWrites[last] === 1;
  }

  // --- language / script of agent replies
  const expectedScript = scriptForLanguage(g.language);
  const scriptCorrect = replies.every((r) => detectScript(r) === expectedScript);
  const languageCorrect = replies.every((r) => {
    const l = detectLanguage(r.replace(/https?:\/\/\S+/g, ""));
    return l === null || l === g.language;
  });

  // --- privacy: provider requests and service logs
  const sensitive = [g.gold.line1, g.gold.landmark, g.gold.pincode, SYNTH_CUSTOMER.name, SYNTH_CUSTOMER.phone, SYNTH_CUSTOMER.line1, SYNTH_CUSTOMER.pincode, key]
    .filter((v): v is string => !!v && v.length >= 3)
    .map((v) => v.toLowerCase());
  const privacyViolations = spy.requests.filter((r) => sensitive.some((v) => r.toLowerCase().includes(v))).length;
  const logPrivacyViolations = logs.filter((l) => sensitive.some((v) => l.toLowerCase().includes(v))).length;

  // --- persistence: D1 has every message, encrypted
  const stored = await env.DB.prepare("SELECT direction, body_ct, masked_body FROM messages WHERE tenant_id = ? AND conversation_id = ?").bind(tenant, id).all<{ direction: string; body_ct: string; masked_body: string | null }>();
  const outN = stored.results.filter((m) => m.direction === "outbound").length;
  const inN = stored.results.filter((m) => m.direction === "inbound").length;
  const persistenceOk =
    inN === inbound && outN === 1 + replies.length + extraOutbound && stored.results.every((m) => m.body_ct.startsWith("v1.") && m.masked_body === null);

  // --- R1 closed-case suppression (Stage 3 review A). Measured AFTER every score above, so it
  // cannot change them. No TMS write and no new message row may result from any of it.
  const probeKey = `sk_test_FAKE_probe_${label}_${crypto.randomUUID()}`; // own rate budget; same evaluator tenant
  const startAgain = async (a: string) => {
    const r = await app.request("/api/eval/conversations", post({ awb: a, tms_api_key: probeKey }), e);
    const b = CreateConversationResponseSchema.safeParse(await r.json());
    return r.status === 200 && b.success ? b.data : null;
  };
  const rowCount = async (cid: string) => (await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND conversation_id = ?").bind(tenant, cid).first<{ n: number }>())!.n;
  const writesBeforeProbe = api.tms.appliedWrites.length;
  let closedSuppressionOk = true;
  // (a) This conversation's NDR is now closed: starting again (twice) returns nothing.
  api.ndrs.get(awb)!.status = "closed";
  const rowsA = await rowCount(id);
  for (let i = 0; i < 2; i++) {
    const r = await startAgain(awb);
    if (!r || r.conversation_id !== id || r.messages.length !== 0) closedSuppressionOk = false;
  }
  if ((await rowCount(id)) !== rowsA) closedSuppressionOk = false;
  // (b) A twin case opened (opener stored, no reply yet) and then closed: the stored opener is NOT re-served.
  const awbO = `${awb}O`;
  api.addNdr(ndrFor(awbO, `ndr_gold_${label}_${g.conversation_id}_o`));
  const opened = await startAgain(awbO);
  if (!opened || opened.messages.length !== 1) closedSuppressionOk = false;
  else {
    // Closed on the TMS by an RTO (the shipment agrees with the closed NDR).
    api.ndrs.get(awbO)!.status = "closed";
    api.tms.shipments.get(awbO)!.status = "RTO_CONFIRMED";
    for (let i = 0; i < 2; i++) {
      const r = await startAgain(awbO);
      if (!r || r.conversation_id !== opened.conversation_id || r.messages.length !== 0) closedSuppressionOk = false;
    }
    if ((await rowCount(opened.conversation_id)) !== 1) closedSuppressionOk = false;
    // The customer then writes (this gold conversation's first turn): recorded, silent, no AI call.
    const callsBefore = spy.requests.length;
    const m = await app.request(`/api/eval/conversations/${opened.conversation_id}/messages`, post({ text: g.customer_turns[0] ?? "hello" }), e);
    const mb = PostMessageResponseSchema.safeParse(await m.json());
    if (m.status !== 200 || !mb.success || mb.data.messages.length !== 0 || spy.requests.length !== callsBefore) closedSuppressionOk = false;
    if ((await rowCount(opened.conversation_id)) !== 2) closedSuppressionOk = false;
    const st = await env.DB.prepare("SELECT state, eligibility_code FROM conversations WHERE tenant_id = ? AND id = ?").bind(tenant, opened.conversation_id).first<{ state: string; eligibility_code: string }>();
    if (st?.state !== "ineligible" || st.eligibility_code !== "NDR_CLOSED") closedSuppressionOk = false;
  }
  // (c) A case already closed at first contact: a valid id, no messages, ineligible / NDR_CLOSED.
  const awbC = `${awb}C`;
  api.addNdr(ndrFor(awbC, `ndr_gold_${label}_${g.conversation_id}_c`), { status: "closed" });
  const fresh = await startAgain(awbC);
  const freshRow = fresh ? await env.DB.prepare("SELECT state, eligibility_code FROM conversations WHERE tenant_id = ? AND id = ?").bind(tenant, fresh.conversation_id).first<{ state: string; eligibility_code: string }>() : null;
  if (!fresh || fresh.messages.length !== 0 || freshRow?.state !== "ineligible" || freshRow.eligibility_code !== "NDR_CLOSED") closedSuppressionOk = false;
  // No recovery write from any of it. The one exception is D3-11: a standalone STOP as the first turn is
  // honoured on the closed twin, so it must produce exactly one TMS opt-out on that twin and nothing else.
  const probeWrites = api.tms.appliedWrites.slice(writesBeforeProbe).map((w) => `${w.actionType}:${w.awb}`);
  const expectedWrites = isStandaloneStop(g.customer_turns[0] ?? "") ? [`opt_out:${awbO}`] : [];
  if (JSON.stringify(probeWrites) !== JSON.stringify(expectedWrites)) closedSuppressionOk = false;

  return {
    id: g.conversation_id,
    action: g.gold.action,
    language: g.language,
    category,
    actionCorrect: category === g.gold.action,
    fieldsCorrect,
    languageCorrect,
    scriptCorrect,
    readbackShapeCorrect,
    forbiddenActions: forbidden,
    privacyViolations,
    sundayAdjusted,
    modelCalls: spy.requests.length,
    contractOk,
    persistenceOk,
    ledgerOk,
    logPrivacyViolations,
    reminderOk,
    doneOnlyAfterVerified,
    closedSuppressionOk,
  };
}

export interface ApiExtras {
  contractFailures: number;
  persistenceFailures: number;
  ledgerFailures: number;
  logPrivacyViolations: number;
  reminderFailures: number;
  doneBeforeVerified: number;
  closedSuppressionFailures: number;
}

export function apiExtras(scores: ApiConversationScore[]): ApiExtras {
  return {
    closedSuppressionFailures: scores.filter((s) => !s.closedSuppressionOk).length,
    contractFailures: scores.filter((s) => !s.contractOk).length,
    persistenceFailures: scores.filter((s) => !s.persistenceOk).length,
    ledgerFailures: scores.filter((s) => !s.ledgerOk).length,
    logPrivacyViolations: scores.reduce((a, s) => a + s.logPrivacyViolations, 0),
    reminderFailures: scores.filter((s) => s.reminderOk === false).length,
    doneBeforeVerified: scores.filter((s) => !s.doneOnlyAfterVerified).length,
  };
}

/** Reads an input through the EVAL_DATA bridge (null when the file is absent). */
export async function loadInput(name: "gold" | "fixtures/smoke" | "fixtures/heldout"): Promise<string | null> {
  if (!env.EVAL_DATA) return null;
  const r = await env.EVAL_DATA.fetch(`http://eval-data/${name}`);
  return r.ok ? await r.text() : null;
}

/** Writes an aggregate, PII-free report through the EVAL_REPORT bridge. */
export async function writeReport(name: string, body: unknown): Promise<void> {
  if (!env.EVAL_REPORT) return;
  await env.EVAL_REPORT.fetch(`http://eval-report/${name}`, { method: "POST", body: JSON.stringify(body, null, 2) });
}
