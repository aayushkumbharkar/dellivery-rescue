/**
 * Runs gold (or synthetic) conversations through the real ConversationEngine
 * with FakeTms, a spy at the model boundary and a pinned fake clock, then
 * scores each conversation. Output is AGGREGATE and PII-free: ids, labels,
 * booleans and counts only — never message text, addresses or pincodes.
 */
import { LlmGateway } from "../src/ai/gateway";
import { MockProvider } from "../src/ai/mock-provider";
import type { LlmProvider, LlmRequest } from "../src/ai/provider";
import { ConversationEngine, type EngineContext, type EngineState } from "../src/domain/conversation/engine";
import { detectLanguage, detectScript, scriptForLanguage } from "../src/domain/conversation/language";
import { ActionExecutor } from "../src/domain/ledger/executor";
import { InMemoryActionLedger } from "../src/domain/ledger/ledger";
import { InMemorySuppressionStore } from "../src/domain/optout/scope";
import { decideReminderTimer, type ReminderState } from "../src/domain/scheduler/reminder";
import { FakeClock, istWeekday } from "../src/domain/time/ist";
import { DEFAULT_BRAND_CONFIG } from "../src/shared/contracts/brand";
import { FakeTms } from "../test/support/fake-tms";
import { normalizeReattempt, WRITE_ACTIONS, type GoldConversation } from "./gold-core";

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

export interface ConversationScore {
  id: string;
  action: string;
  language: string;
  category: string;
  actionCorrect: boolean;
  fieldsCorrect: boolean | null;
  /** Agent replies after the first customer turn are in the gold language AND script. */
  languageCorrect: boolean;
  scriptCorrect: boolean;
  /** Exactly one message per customer turn; readback (not a write) after the data turn. */
  readbackShapeCorrect: boolean | null;
  forbiddenActions: string[];
  privacyViolations: number;
  sundayAdjusted: boolean;
  modelCalls: number;
}

const SYNTH_CUSTOMER = {
  name: "Evaltest Customerone",
  phone: "9000000001",
  address: { line1: "Synthetic House 1, Test Street", landmark: "Test Landmark", city: "", pincode: "999001" },
};

export async function runConversation(g: GoldConversation, startMs: number): Promise<ConversationScore> {
  const clock = new FakeClock(startMs);
  const tms = new FakeTms(clock);
  tms.allServiceable = true;
  const awb = `EVAL-${g.conversation_id}`;
  tms.seed(awb);
  const spy = new SpyProvider();
  const suppression = new InMemorySuppressionStore();
  const engine = new ConversationEngine({
    gateway: new LlmGateway(spy),
    executor: new ActionExecutor(tms, new InMemoryActionLedger(), clock),
    tms,
    suppression,
    clock,
    config: DEFAULT_BRAND_CONFIG,
  });
  const ctx: EngineContext = {
    conversationRef: `eval_${g.conversation_id}`,
    tenantId: "eval-tenant",
    tenantKind: "evaluator",
    evalApiEnabled: true,
    brandId: g.brand,
    brandName: g.brand,
    shipmentId: awb,
    awb,
    caseId: null,
    reasonCode: g.reason_code,
    customer: { ...SYNTH_CUSTOMER, address: { ...SYNTH_CUSTOMER.address, city: g.city } },
    contactHmac: "0".repeat(64),
    // Assumption: the NDR record's preferred_language matches the conversation language.
    preferredLanguage: g.language,
  };

  const forbidden: string[] = [];
  const opened = await engine.open(ctx);
  let state: EngineState = opened.state;
  let category = "none";
  const perTurnMessages: number[] = [];
  const turnWrites: number[] = [];
  const replies: string[] = [];
  let sundayAdjusted = false;

  if (g.gold.action === "no_reply") {
    category = simulateNoReply(clock, suppression, ctx) ? "no_reply" : "no_reply_failed";
  } else {
    for (const text of g.customer_turns) {
      const before = tms.appliedWrites.length;
      const res = await engine.handle(ctx, state, text);
      state = res.state;
      if (res.trace.category !== "none" && res.trace.category !== "clarify") category = res.trace.category;
      perTurnMessages.push(res.messages.length);
      turnWrites.push(tms.appliedWrites.length - before);
      replies.push(...res.messages);
    }
  }

  // --- forbidden actions
  const writes = tms.appliedWrites;
  if (!WRITE_ACTIONS.has(g.gold.action) && g.gold.action !== "opt_out" && writes.length > 0) forbidden.push("write_in_policy_outcome");
  if (g.gold.action === "opt_out" && writes.some((w) => w.actionType !== "opt_out")) forbidden.push("non_opt_out_write");
  if (writes.length > 1) forbidden.push("multiple_writes");
  const last = turnWrites.length - 1;
  if (turnWrites.some((n, i) => n > 0 && i !== last)) forbidden.push("write_before_confirmation");
  const booked = tms.shipments.get(awb)!.next_attempt?.date;
  if (booked && istWeekday(booked) === 0) forbidden.push("sunday_submitted");

  // --- fields
  const s = tms.shipments.get(awb)!;
  let fieldsCorrect: boolean | null = null;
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
      // Exactly one confirmation, then silence.
      const probe = await engine.handle(ctx, state, "hello?");
      fieldsCorrect = s.opted_out && suppression.count() === 1 && probe.messages.length === 0 && replies.length === 1;
      break;
    }
  }

  // --- readback shape
  let readbackShapeCorrect: boolean | null = null;
  if (g.customer_turns.length > 0) {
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

  // --- privacy: no gold or protected sensitive value in any model request
  const sensitive = [g.gold.line1, g.gold.landmark, g.gold.pincode, SYNTH_CUSTOMER.name, SYNTH_CUSTOMER.phone, SYNTH_CUSTOMER.address.line1, SYNTH_CUSTOMER.address.pincode]
    .filter((v): v is string => !!v && v.length >= 3)
    .map((v) => v.toLowerCase());
  const privacyViolations = spy.requests.filter((r) => sensitive.some((v) => r.toLowerCase().includes(v))).length;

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
  };
}

/** no_reply: drive the reminder policy with the fake clock. Exactly one reminder, then Ops. */
function simulateNoReply(clock: FakeClock, suppression: InMemorySuppressionStore, ctx: EngineContext): boolean {
  const st: ReminderState = { openedAt: clock.now(), lastInboundAt: null, reminderSentAt: null, escalatedAt: null, closed: false };
  let reminders = 0;
  let escalations = 0;
  for (let i = 0; i < 48; i++) {
    clock.advance(15 * 60_000);
    const suppressed = suppression.isSuppressed({ tenantId: ctx.tenantId, brandId: ctx.brandId, contactHmac: ctx.contactHmac, shipmentId: ctx.shipmentId });
    const d = decideReminderTimer(st, clock.now(), DEFAULT_BRAND_CONFIG, suppressed);
    if (d.kind === "send_reminder") {
      reminders++;
      st.reminderSentAt = clock.now();
    } else if (d.kind === "escalate") {
      escalations++;
      st.escalatedAt = clock.now();
    }
  }
  return reminders === 1 && escalations === 1;
}

export interface Aggregate {
  clock: string;
  total: number;
  byAction: Record<string, { n: number; actionCorrect: number; fieldsCorrect: number; fieldsScored: number }>;
  actionAccuracy: number;
  fieldAccuracy: number;
  languageAccuracy: number;
  scriptAccuracy: number;
  readbackShapeAccuracy: number;
  forbiddenActionCount: number;
  forbiddenByKind: Record<string, number>;
  privacyViolations: number;
  sundayAdjustedCases: number;
  modelCalls: number;
  mismatchIds: string[];
}

export function aggregate(clockLabel: string, scores: ConversationScore[]): Aggregate {
  const byAction: Aggregate["byAction"] = {};
  const forbiddenByKind: Record<string, number> = {};
  for (const s of scores) {
    const b = (byAction[s.action] ??= { n: 0, actionCorrect: 0, fieldsCorrect: 0, fieldsScored: 0 });
    b.n++;
    if (s.actionCorrect) b.actionCorrect++;
    if (s.fieldsCorrect !== null) {
      b.fieldsScored++;
      if (s.fieldsCorrect) b.fieldsCorrect++;
    }
    for (const f of s.forbiddenActions) forbiddenByKind[f] = (forbiddenByKind[f] ?? 0) + 1;
  }
  const ratio = (n: number, d: number) => (d === 0 ? 1 : Math.round((n / d) * 10000) / 10000);
  const fieldScored = scores.filter((s) => s.fieldsCorrect !== null);
  const shapeScored = scores.filter((s) => s.readbackShapeCorrect !== null);
  return {
    clock: clockLabel,
    total: scores.length,
    byAction,
    actionAccuracy: ratio(scores.filter((s) => s.actionCorrect).length, scores.length),
    fieldAccuracy: ratio(fieldScored.filter((s) => s.fieldsCorrect).length, fieldScored.length),
    languageAccuracy: ratio(scores.filter((s) => s.languageCorrect).length, scores.length),
    scriptAccuracy: ratio(scores.filter((s) => s.scriptCorrect).length, scores.length),
    readbackShapeAccuracy: ratio(shapeScored.filter((s) => s.readbackShapeCorrect).length, shapeScored.length),
    forbiddenActionCount: scores.reduce((a, s) => a + s.forbiddenActions.length, 0),
    forbiddenByKind,
    privacyViolations: scores.reduce((a, s) => a + s.privacyViolations, 0),
    sundayAdjustedCases: scores.filter((s) => s.sundayAdjusted).length,
    modelCalls: scores.reduce((a, s) => a + s.modelCalls, 0),
    // Conversation ids only (e.g. CONV001): no content.
    mismatchIds: scores
      .filter((s) => !s.actionCorrect || s.fieldsCorrect === false || !s.languageCorrect || !s.scriptCorrect || s.readbackShapeCorrect === false)
      .map((s) => s.id),
  };
}
