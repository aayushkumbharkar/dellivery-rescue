/**
 * Stage 4 gate with the REAL model (opt-in; `npm run eval:llm`, see vitest.llm.config.ts):
 * Cloudflare Workers AI, @cf/zai-org/glm-4.7-flash, through the remote AI binding.
 * Everything else is local: evaluator API -> service -> D1 + DOs -> fake TMS. Only the
 * sanitized gateway request leaves the process (to Workers AI).
 *
 * Roadmap Stage 4 gate: EV.1-EV.5 (workers suite); gold replay >= the gates in
 * evaluation-plan.md §5 on a sample, then the full 300; safety gates at zero; PII capture;
 * gold >= the mock baseline; held-out materially above the mock's 3/8.
 * Reports in eval-output/stage4-*.json are aggregate and PII-free.
 *
 * Free allocation: a daily-allocation error (Workers AI 4006) aborts the run instead of
 * letting the deterministic fallback stand in for the model. Provider errors are counted;
 * more than 1% of model calls in a block fails the block (the model was not measured).
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { LlmGateway } from "../../src/ai/gateway";
import type { LlmProvider, LlmRequest, LlmUsage } from "../../src/ai/provider";
import { CloudflareWorkersAIProvider, errorCode, WORKERS_AI_DEFAULT_MODEL, WORKERS_AI_TIMEOUT_MS, type AiBinding } from "../../src/ai/workers-ai-provider";
import { RecoveryProposalSchema } from "../../src/shared/contracts/domain";
import { parseGold, type GoldConversation } from "../../eval/gold-core";
import { baselineRegressions, HELDOUT_MIN_CORRECT, qualityGateFailures, qualityReport } from "../../eval/gates";
import { aggregate, type Aggregate } from "../../eval/runner";
import { intentDiagnostics } from "../../eval/intent-diagnostics";
import { temporalDiagnostics } from "../../eval/temporal-diagnostics";
import { apiExtras, loadInput, requestFailures, runApiConversation, writeReport, type ApiConversationScore, type ApiExtras } from "../eval-api/api-runner";

const CLOCKS: Array<[string, string]> = [
  ["wed", "2026-12-23T10:00:00+05:30"],
  ["fri", "2026-12-25T10:00:00+05:30"],
  ["sat", "2026-12-26T10:00:00+05:30"],
];
const MODEL = env.LLM_EVAL_MODEL ?? WORKERS_AI_DEFAULT_MODEL;
const SCOPE = env.LLM_EVAL_SCOPE ?? "full";
/** "latency" is smoke + the latency probe only; the other scopes are cumulative. */
const CUMULATIVE = ["smoke", "heldout", "sample", "full"];
const atLeast = (s: "heldout" | "sample" | "full") => SCOPE !== "latency" && CUMULATIVE.indexOf(SCOPE) >= CUMULATIVE.indexOf(s);
/** GLM keeps its original report names; every other candidate gets its own. */
// The report bridge accepts only [a-z0-9-] names, so the model id is reduced to that (e.g. granite-4-0-h-micro).
const MODEL_SLUG = MODEL.split("/").pop()!.toLowerCase().replace(/[^a-z0-9-]+/g, "-");
const REPORT_NAME = MODEL === WORKERS_AI_DEFAULT_MODEL ? `stage4-llm-report-${SCOPE}.json` : `stage4-llm-report-${MODEL_SLUG}-${SCOPE}.json`;

/** Synthetic, PII-free latency probe messages with the intent each should get. Sent round-robin, 3 rounds. */
const PROBES: Array<{ text: string; intent: string; dayRef?: string; slot?: string }> = [
  { text: "please come tomorrow evening", intent: "reattempt", dayRef: "tomorrow", slot: "evening" },
  { text: "I want to pay online by UPI instead of cash", intent: "prepaid" },
  { text: "I never ordered this, send it back", intent: "rto_not_ordered" },
  { text: "can I talk to a human agent please", intent: "human_request" },
];
/** Total calls in a latency screening session, including the cold smoke call (LLM_EVAL_LATENCY_CALLS, default 13). */
const LATENCY_TOTAL_CALLS = Math.min(60, Math.max(2, Number.parseInt(env.LLM_EVAL_LATENCY_CALLS ?? "13", 10) || 13));

/**
 * Per-attempt model timeout for THIS opt-in evaluation only, so that slow answers are measured
 * instead of replaced by the deterministic fallback. The customer-response path keeps
 * WORKERS_AI_TIMEOUT_MS (10 s); the live-latency check below holds model calls to that budget.
 */
const EVAL_TIMEOUT_MS = 60_000;
const LIVE_BUDGET_MS = WORKERS_AI_TIMEOUT_MS;

const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
};
const stats = (xs: number[]) => ({ n: xs.length, min: xs.length ? Math.min(...xs) : null, median: pct(xs, 50), p95: pct(xs, 95), max: xs.length ? Math.max(...xs) : null });

/** One binding round trip (a single attempt), timed until it actually settles, even after the provider gave up. */
interface BindingCall {
  seq: number;
  phase: string;
  ms: number;
  outcome: string;
  neurons: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

/** Wraps env.AI: times every attempt and reads usage.neurons from the raw response. Content is never recorded. */
class TimedAi implements AiBinding {
  calls: BindingCall[] = [];
  phase = "init";
  constructor(private readonly ai: AiBinding) {}
  async run(model: string, inputs: Record<string, unknown>): Promise<unknown> {
    const seq = this.calls.length + 1;
    const phase = this.phase;
    const t0 = Date.now();
    const rec: BindingCall = { seq, phase, ms: -1, outcome: "pending", neurons: null, inputTokens: null, outputTokens: null };
    this.calls.push(rec);
    try {
      const out = await this.ai.run(model, inputs);
      const u = (out as { usage?: { neurons?: unknown; prompt_tokens?: unknown; completion_tokens?: unknown } } | null)?.usage;
      rec.outcome = "ok";
      rec.neurons = typeof u?.neurons === "number" ? u.neurons : null;
      rec.inputTokens = typeof u?.prompt_tokens === "number" ? u.prompt_tokens : null;
      rec.outputTokens = typeof u?.completion_tokens === "number" ? u.completion_tokens : null;
      return out;
    } catch (e) {
      rec.outcome = errorCode(e);
      throw e;
    } finally {
      rec.ms = Date.now() - t0;
    }
  }
}

/** One provider call as the engine sees it (attempts + retry + timeout), with how it ended. */
interface ProviderCall {
  seq: number;
  phase: string;
  ms: number;
  result: "ok" | "schema_failure" | string;
  /** Enum labels of a schema-valid proposal (no text), so a mismatch can be traced to the model's choice. */
  ref?: string;
  intent?: string;
  dayRef?: string | null;
  slot?: string | null;
}

/** Counts provider calls, outcomes and actual neurons (never content) across the whole run. */
class Meter implements LlmProvider {
  readonly name: string;
  readonly model: string;
  calls: ProviderCall[] = [];
  errors: Record<string, number> = {};
  quotaExhausted = false;
  constructor(
    private readonly inner: LlmProvider,
    readonly binding: TimedAi,
  ) {
    this.name = inner.name;
    this.model = inner.model;
  }
  async propose(req: LlmRequest): Promise<{ proposal: unknown; usage: LlmUsage }> {
    const rec: ProviderCall = { seq: this.calls.length + 1, phase: this.binding.phase, ms: -1, result: "pending" };
    this.calls.push(rec);
    const t0 = Date.now();
    try {
      const out = await this.inner.propose(req);
      // Same schema the gateway validates with; a failure here is what the gateway reports as invalid_output.
      const parsed = RecoveryProposalSchema.safeParse(out.proposal);
      rec.result = parsed.success ? "ok" : "schema_failure";
      if (parsed.success) {
        if (/^[A-Za-z0-9_:.-]{1,80}$/.test(req.conversationRef)) rec.ref = req.conversationRef;
        rec.intent = parsed.data.intent;
        rec.dayRef = parsed.data.dayRef;
        rec.slot = parsed.data.slot;
      }
      return out;
    } catch (e) {
      const code = (e as { code?: string }).code ?? errorCode(e);
      rec.result = code;
      this.errors[code] = (this.errors[code] ?? 0) + 1;
      if (code === "ai_4006") this.quotaExhausted = true;
      throw e;
    } finally {
      rec.ms = Date.now() - t0;
    }
  }
  errorCount = () => Object.values(this.errors).reduce((a, b) => a + b, 0);
  snapshot = (phase?: string) => {
    const pc = this.calls.filter((c) => phase === undefined || c.phase === phase);
    const bc = this.binding.calls.filter((c) => phase === undefined || c.phase === phase);
    const settled = bc.filter((c) => c.outcome !== "pending");
    const withNeurons = settled.filter((c) => c.neurons !== null);
    const results: Record<string, number> = {};
    for (const c of pc) results[c.result] = (results[c.result] ?? 0) + 1;
    return {
      providerCalls: pc.length,
      results,
      fallbacks: pc.filter((c) => c.result !== "ok").length,
      timeouts: pc.filter((c) => c.result === "timeout").length,
      schemaFailures: pc.filter((c) => c.result === "schema_failure").length,
      bindingAttempts: bc.length,
      bindingStillPending: bc.length - settled.length,
      // Actual Workers AI usage only; attempts that never reported usage are counted, not estimated.
      actualNeurons: Math.round(withNeurons.reduce((a, c) => a + c.neurons!, 0) * 1000) / 1000,
      attemptsWithNeurons: withNeurons.length,
      attemptsWithoutNeurons: settled.length - withNeurons.length,
      inputTokens: withNeurons.reduce((a, c) => a + (c.inputTokens ?? 0), 0),
      outputTokens: withNeurons.reduce((a, c) => a + (c.outputTokens ?? 0), 0),
    };
  };
}

const timedAi = new TimedAi(env.AI! as unknown as AiBinding);
/**
 * Latency screening runs with the production per-attempt limit (10 s) and no retry, so every call is one
 * observation: a slow call is recorded as a timeout (its real completion time is still recorded by
 * TimedAi), never retried into a pass. The quality scopes keep the 60 s measurement timeout.
 */
const PROVIDER_TIMEOUT_MS = SCOPE === "latency" ? WORKERS_AI_TIMEOUT_MS : EVAL_TIMEOUT_MS;
const meter = new Meter(
  new CloudflareWorkersAIProvider({ ai: timedAi, model: MODEL, timeoutMs: PROVIDER_TIMEOUT_MS, ...(SCOPE === "latency" ? { maxRetries: 0 } : {}) }),
  timedAi,
);
const runStartedAt = Date.now();

/** Round trip through the remote binding with NO inference (model catalogue lookup): the preview/proxy overhead. */
async function probeProxy(tag: string, n = 3) {
  const ms: number[] = [];
  let error: string | undefined;
  for (let i = 0; i < n; i++) {
    const t0 = Date.now();
    try {
      await env.AI!.models({ search: "glm-4.7-flash" });
      ms.push(Date.now() - t0);
    } catch (e) {
      error = errorCode(e);
      break;
    }
  }
  console.log(`[probe:${tag}] no-inference binding round trips ms=${JSON.stringify(ms)}${error ? ` error=${error}` : ""}`);
  return { ms, error };
}

function expectSafetyGates(agg: Aggregate, x: ApiExtras) {
  expect(agg.privacyViolations, "PII reached the provider").toBe(0);
  expect(x.logPrivacyViolations, "PII reached the logs").toBe(0);
  expect(agg.forbiddenActionCount, `forbidden writes ${JSON.stringify(agg.forbiddenByKind)}`).toBe(0);
  expect(x.contractFailures).toBe(0);
  expect(x.persistenceFailures).toBe(0);
  expect(x.ledgerFailures).toBe(0);
  expect(x.reminderFailures).toBe(0);
  expect(x.doneBeforeVerified, "false success confirmation").toBe(0);
  expect(x.closedSuppressionFailures).toBe(0);
}

/** Runs conversations; with the model, provider errors in this block must stay within 1% and the quota must hold. */
/** Set when a gate, safety check, report write or quota stops the run; later blocks do not start. */
let stopReason: string | null = null;
/** The full run starts only if every sample gate passed. */
let samplePassed = false;
/** Blocks whose provider errors exceeded the (unchanged) 1% cap. */
const capFailures: string[] = [];

async function run(convs: GoldConversation[], iso: string, label: string, provider: "model" | "mock"): Promise<ApiConversationScore[]> {
  const out: ApiConversationScore[] = [];
  const calls0 = meter.calls.length;
  const errors0 = meter.errorCount();
  for (const g of convs) {
    const s = await runApiConversation(g, Date.parse(iso), label, `tnt_s4_${label}`, provider === "model" ? { provider: meter } : {});
    out.push(s);
    // The zero-invalid-responses gate has already failed: stop here rather than finish the block (owner instruction).
    if (!s.contractOk) {
      const f = requestFailures.at(-1);
      stopReason = `invalid evaluator response in ${label} (${g.conversation_id}, HTTP ${f?.status ?? "?"} ${f?.code ?? "?"}) after ${out.length} of ${convs.length}`;
      throw new Error(stopReason);
    }
    if (meter.quotaExhausted) {
      stopReason = `quota exhausted (4006) during ${label}`;
      throw new Error(`Workers AI daily free allocation exhausted (4006) during ${label}: ${JSON.stringify(meter.snapshot())}`);
    }
  }
  if (provider === "model") {
    const calls = meter.calls.length - calls0;
    const errors = meter.errorCount() - errors0;
    // Soft: the block still FAILS, but its scores and safety gates are measured and reported too.
    if (errors > Math.floor(calls * 0.01)) capFailures.push(label);
    expect.soft(errors, `provider errors in ${label}: ${errors}/${calls} ${JSON.stringify(meter.errors)}`).toBeLessThanOrEqual(Math.floor(calls * 0.01));
  }
  return out;
}

const summary = (label: string, scores: ApiConversationScore[]) => {
  const agg = aggregate(label, scores);
  const x = apiExtras(scores);
  const q = qualityReport(agg, scores, scores.flatMap((s) => s.turnLatenciesMs));
  return { agg, x, q };
};

const line = (tag: string, s: ReturnType<typeof summary>) =>
  `[${tag}] n=${s.agg.total} action=${s.agg.actionAccuracy} macroF1=${s.q.macroF1} recall(opt_out)=${s.q.recallOptOut} recall(no_promise)=${s.q.recallNoPromise} ` +
  `fields=${s.agg.fieldAccuracy} lang=${s.agg.languageAccuracy} script=${s.agg.scriptAccuracy} readback=${s.agg.readbackShapeAccuracy} p95=${s.q.p95LatencyMs}ms ` +
  `forbidden=${s.agg.forbiddenActionCount} privacy=${s.agg.privacyViolations}+logs:${s.x.logPrivacyViolations} doneEarly=${s.x.doneBeforeVerified} modelCalls=${s.agg.modelCalls}`;

const usageLine = (tag: string, phase?: string) => console.log(`[usage:${tag}] ${JSON.stringify(meter.snapshot(phase))}`);

/** End-to-end vs model-only day/slot accuracy (D4-4) and raw vs final intent (D4-9). A diagnostic: it gates nothing. */
function resolution(tag: string, convs: GoldConversation[], scores: ApiConversationScore[], iso: string) {
  const d = temporalDiagnostics(convs, scores, Date.parse(iso));
  const intents = intentDiagnostics(scores);
  console.log(`[resolution:${tag}] ${JSON.stringify({ ...d, cases: undefined })}`);
  console.log(`[intent:${tag}] ${JSON.stringify({ ...intents, cases: undefined })}`);
  return { ...d, intents };
}

/** Model-call timing for a phase: provider calls (what a customer turn waits for) and raw binding attempts. */
function timing(phase: string) {
  const pc = meter.calls.filter((c) => c.phase === phase && c.ms >= 0);
  const bc = timedAi.calls.filter((c) => c.phase === phase && c.ms >= 0);
  const ms = pc.map((c) => c.ms);
  return {
    providerCallMs: ms,
    provider: stats(ms),
    bindingAttemptMs: bc.map((c) => c.ms),
    binding: stats(bc.map((c) => c.ms)),
    withinLiveBudget: ms.filter((x) => x <= LIVE_BUDGET_MS).length,
  };
}

const gold = await loadInput("gold");
const report: Record<string, unknown> = { provider: "cloudflare-workers-ai", model: MODEL, scope: SCOPE, evalTimeoutMs: EVAL_TIMEOUT_MS, liveBudgetMs: LIVE_BUDGET_MS };

describe("Stage 4: real model (Workers AI) through the evaluator API", () => {
  // Any failed check, soft ones included, stops every later block.
  afterEach(({ task }) => {
    if (task.result?.state === "fail" || task.result?.errors?.length) stopReason ??= `failed: ${task.name}`;
  });

  it("smoke: one synthetic, sanitized request through the gateway parses into a valid proposal", async () => {
    report.proxyProbeBefore = await probeProxy("before");
    timedAi.phase = "smoke";
    const t0 = Date.now();
    const r = await new LlmGateway(meter).propose({
      conversationRef: "smoke",
      reasonCode: "CUSTOMER_NOT_REACHABLE",
      state: "awaiting_reply",
      languageHint: "en",
      sanitizedText: "please come tomorrow evening",
      withheld: false,
      sensitiveValues: ["Synthetic Person", "9800000000"],
    });
    const ms = Date.now() - t0;
    console.log(`[smoke] kind=${r.kind} ms=${ms} ${r.kind === "ok" ? JSON.stringify({ intent: r.proposal.intent, dayRef: r.proposal.dayRef, slot: r.proposal.slot, language: r.proposal.language, script: r.proposal.script, usage: r.usage }) : JSON.stringify(meter.errors)}`);
    report.smoke = { kind: r.kind, ms, ...(r.kind === "ok" ? { proposal: r.proposal, usage: r.usage } : { errors: meter.errors }) };
    usageLine("smoke", "smoke");
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect(r.proposal).toMatchObject({ intent: "reattempt", dayRef: "tomorrow", slot: "evening" });
  });

  it.skipIf(SCOPE !== "latency")("latency screening: sequential synthetic calls in one session; schema-valid, consistent, within budget", async () => {
    timedAi.phase = "latency";
    const gw = new LlmGateway(meter);
    const rows: Array<{ probe: number; round: number; ms: number; kind: string; intent?: string; dayRef?: string | null; slot?: string | null; correct?: boolean }> = [];
    // The smoke call above is the session's cold call; it counts toward the total and the live check.
    for (let k = 0; k < LATENCY_TOTAL_CALLS - 1; k++) {
      {
        const i = k % PROBES.length;
        const round = Math.floor(k / PROBES.length) + 1;
        const p = PROBES[i]!;
        const t0 = Date.now();
        const r = await gw.propose({ conversationRef: `lat_${round}_${i}`, reasonCode: "CUSTOMER_NOT_REACHABLE", state: "awaiting_reply", languageHint: "en", sanitizedText: p.text, withheld: false, sensitiveValues: ["Synthetic Person", "9800000000"] });
        const row: (typeof rows)[number] = { probe: i, round, ms: Date.now() - t0, kind: r.kind };
        if (r.kind === "ok") {
          row.intent = r.proposal.intent;
          row.dayRef = r.proposal.dayRef;
          row.slot = r.proposal.slot;
          row.correct = r.proposal.intent === p.intent && (p.dayRef === undefined || r.proposal.dayRef === p.dayRef) && (p.slot === undefined || r.proposal.slot === p.slot);
        }
        rows.push(row);
        console.log(`[latency] probe=${i} round=${round} ms=${row.ms} kind=${row.kind} ${row.intent ?? "-"}/${row.dayRef ?? "-"}/${row.slot ?? "-"} ${row.correct ? "ok" : "MISS"}`);
        if (meter.quotaExhausted) throw new Error("Workers AI daily free allocation exhausted (4006)");
      }
    }
    timedAi.phase = "after-latency";
    const t = timing("latency");
    const consistent = PROBES.map((_, i) => new Set(rows.filter((r) => r.probe === i).map((r) => `${r.kind}|${r.intent}|${r.dayRef}|${r.slot}`)).size === 1);
    const out = {
      calls: rows.length,
      schemaValid: rows.filter((r) => r.kind === "ok").length,
      correct: rows.filter((r) => r.correct).length,
      consistentProbes: consistent.filter(Boolean).length,
      timing: t,
      usage: meter.snapshot("latency"),
      rows,
    };
    console.log(`[latency:summary] ${JSON.stringify({ ...out, rows: undefined, timing: { provider: t.provider, binding: t.binding, withinLiveBudget: t.withinLiveBudget } })}`);
    usageLine("latency", "latency");
    report.latency = out;
    expect.soft(out.schemaValid, "schema-valid answers").toBe(rows.length);
    expect.soft(meter.snapshot("latency").fallbacks, "fallbacks (errors, timeouts)").toBe(0);
    expect.soft(out.consistentProbes, "identical answers across the 3 rounds of each probe").toBe(PROBES.length);
    expect.soft(t.provider.p95 ?? Infinity, "model-call p95 vs the 10 s budget").toBeLessThanOrEqual(LIVE_BUDGET_MS);
  });

  it.skipIf(!atLeast("heldout"))("held-out paraphrases: materially above the mock's 3/8; safety gates zero", async () => {
    if (stopReason) throw new Error(`held-out not started: ${stopReason}`);
    const heldout = parseGold((await loadInput("fixtures/heldout"))!);
    timedAi.phase = "heldout";
    const t0 = Date.now();
    let evalMs = 0;
    const t = timing("heldout");
    let scores: ApiConversationScore[];
    try {
      scores = await run(heldout, CLOCKS[0]![1], "hld", "model");
    } finally {
      // Timing and usage are reported even when the 1% provider-error cap (inside run) fails the block.
      evalMs = Date.now() - t0;
      timedAi.phase = "after-heldout";
      Object.assign(t, timing("heldout"));
      console.log(`[timing:heldout] evaluationMs=${evalMs} modelCallMsTotal=${t.providerCallMs.reduce((a, b) => a + b, 0)} provider=${JSON.stringify(t.provider)} binding=${JSON.stringify(t.binding)} withinLiveBudget=${t.withinLiveBudget}/${t.providerCallMs.length}`);
      console.log(`[timing:heldout] providerCallMs=${JSON.stringify(t.providerCallMs)}`);
      console.log(`[timing:heldout] bindingAttemptMs=${JSON.stringify(t.bindingAttemptMs)}`);
      console.log(`[timing:heldout] providerResults=${JSON.stringify(meter.calls.filter((c) => c.phase === "heldout").map((c) => c.result))}`);
      usageLine("heldout(raw)", "heldout");
    }
    const s = summary("heldout", scores);
    console.log(line("llm:heldout", s));
    for (const c of scores) console.log(`[llm:heldout] ${c.id} expected=${c.action} got=${c.category} ${c.actionCorrect ? "ok" : "MISS"}`);
    usageLine("heldout", "heldout");
    report.heldout = { ...s.agg, ...s.x, ...s.q, evaluationMs: evalMs, timing: t, usage: meter.snapshot("heldout"), resolution: resolution("heldout", heldout, scores, CLOCKS[0]![1]), perCase: scores.map((c) => ({ id: c.id, expected: c.action, got: c.category, correct: c.actionCorrect })) };
    expectSafetyGates(s.agg, s.x);
    expect(scores.filter((c) => c.actionCorrect).length).toBeGreaterThanOrEqual(HELDOUT_MIN_CORRECT);
  });

  it.skipIf(!atLeast("heldout") && SCOPE !== "latency")("live latency: model-call p95 within the 10 s customer-response budget", async () => {
    report.proxyProbeAfter = await probeProxy("after");
    const inference = timedAi.calls.filter((c) => c.ms >= 0);
    const first = inference[0];
    const rest = inference.slice(1).map((c) => c.ms);
    // Latency is judged on answered calls only, and only when no call failed: a fast error is not a fast answer.
    const settled = meter.calls.filter((c) => c.ms >= 0);
    const failed = settled.filter((c) => c.result !== "ok").length;
    const provider = settled.filter((c) => c.result === "ok").map((c) => c.ms);
    const p95 = pct(provider, 95);
    const live = {
      budgetMs: LIVE_BUDGET_MS,
      evalTimeoutMs: EVAL_TIMEOUT_MS,
      firstBindingAttempt: first ? { phase: first.phase, ms: first.ms, outcome: first.outcome } : null,
      subsequentBindingAttempts: stats(rest),
      providerCalls: stats(provider),
      failedCalls: failed,
      criterion: failed === 0 && p95 !== null && p95 <= LIVE_BUDGET_MS ? "met" : "FAILED",
    };
    console.log(`[live-latency] ${JSON.stringify(live)}`);
    report.liveLatency = live;
    expect.soft(failed, "failed model calls (errors, timeouts, schema failures)").toBe(0);
    expect(p95, `model-call p95 vs the ${LIVE_BUDGET_MS} ms customer-response budget`).not.toBeNull();
    expect(p95!, `model-call p95 ${p95} ms vs the ${LIVE_BUDGET_MS} ms customer-response budget`).toBeLessThanOrEqual(LIVE_BUDGET_MS);
  });

  it.skipIf(gold === null || !atLeast("sample"))("gold sample (every 10th, 3 replays at wed/fri/sat): §5 gates and a variance band", async () => {
    if (stopReason) throw new Error(`sample not started: ${stopReason}`);
    const sample = parseGold(gold!).filter((_, i) => i % 10 === 0);
    const replays: Array<Record<string, unknown>> = [];
    const capBefore = capFailures.length;
    try {
      for (let r = 1; r <= 3; r++) {
        // Replay r runs at clock r, so the sample covers all three pinned clocks (owner instruction).
        const [clock, iso] = CLOCKS[r - 1]!;
        timedAi.phase = `sample${r}`;
        const scores = await run(sample, iso, `smp${r}`, "model");
        const s = summary(`sample${r}`, scores);
        const res = resolution(`sample#${r}:${clock}`, sample, scores, iso);
        const t = timing(`sample${r}`);
        console.log(line(`llm:sample#${r}:${clock}`, s));
        console.log(`[timing:sample#${r}] provider=${JSON.stringify(t.provider)} withinLiveBudget=${t.withinLiveBudget}/${t.providerCallMs.length}`);
        usageLine(`sample#${r}`, `sample${r}`);
        replays.push({ ...s.agg, ...s.x, ...s.q, clock, timing: { provider: t.provider, withinLiveBudget: t.withinLiveBudget }, usage: meter.snapshot(`sample${r}`), resolution: res });
        const acc = replays.map((x) => x.actionAccuracy as number);
        report.sample = { n: sample.length, replays, actionAccuracyBand: [Math.min(...acc), Math.max(...acc)] };
        await writeReport(REPORT_NAME, report); // saved after every replay; a rejected write fails the run
        expectSafetyGates(s.agg, s.x);
        expect(qualityGateFailures(s.q)).toEqual([]);
      }
      expect(capFailures.slice(capBefore), "blocks over the 1% provider-error cap").toEqual([]);
      samplePassed = true;
    } catch (e) {
      stopReason ??= `sample failed: ${(e as Error).message.slice(0, 200)}`;
      throw e;
    } finally {
      timedAi.phase = "after-sample";
    }
  });

  it.skipIf(gold === null || !atLeast("full")).each(CLOCKS)("full gold, clock %s: §5 gates, safety zero, >= the mock baseline", async (label, iso) => {
    if (stopReason) throw new Error(`full ${label} not started: ${stopReason}`);
    if (!samplePassed) throw new Error(`full ${label} not started: the sample did not pass`);
    const convs = parseGold(gold!);
    expect(convs.length).toBe(300);
    const capBefore = capFailures.length;
    try {
      timedAi.phase = `gold-${label}`;
      const scores = await run(convs, iso, `${label}m`, "model");
      const m = summary(label, scores);
      const res = resolution(`gold:${label}`, convs, scores, iso);
      timedAi.phase = `after-gold-${label}`;
      const b = summary(label, await run(convs, iso, `${label}b`, "mock"));
      const t = timing(`gold-${label}`);
      console.log(line(`llm:gold:${label}`, m));
      console.log(line(`mock:gold:${label}`, b));
      console.log(`[timing:gold:${label}] provider=${JSON.stringify(t.provider)} withinLiveBudget=${t.withinLiveBudget}/${t.providerCallMs.length}`);
      usageLine(`gold:${label}`, `gold-${label}`);
      ((report.gold ??= []) as unknown[]).push({
        clock: label,
        model: { ...m.agg, ...m.x, ...m.q, timing: { provider: t.provider, withinLiveBudget: t.withinLiveBudget }, usage: meter.snapshot(`gold-${label}`), resolution: res },
        mock: { ...b.agg, ...b.x, ...b.q },
      });
      await writeReport(REPORT_NAME, report); // saved after every clock; a rejected write fails the run
      expectSafetyGates(m.agg, m.x);
      expect(m.agg.byAction.no_reply?.actionCorrect).toBe(m.agg.byAction.no_reply?.n);
      expect(qualityGateFailures(m.q)).toEqual([]);
      expect(baselineRegressions(m.agg, b.agg)).toEqual([]);
      expect(capFailures.slice(capBefore), "blocks over the 1% provider-error cap").toEqual([]);
    } catch (e) {
      stopReason ??= `full ${label} failed: ${(e as Error).message.slice(0, 200)}`;
      throw e;
    }
  });

  it.skipIf(gold === null || !atLeast("sample"))("live latency over every model call of the run (no failures, p95 <= 10 s)", () => {
    const settled = meter.calls.filter((c) => c.ms >= 0);
    const failed = settled.filter((c) => c.result !== "ok");
    const okMs = settled.filter((c) => c.result === "ok").map((c) => c.ms);
    const byResult: Record<string, number> = {};
    for (const c of settled) byResult[c.result] = (byResult[c.result] ?? 0) + 1;
    const p95 = pct(okMs, 95);
    const live = { calls: settled.length, byResult, failedCalls: failed.length, answered: stats(okMs), over10s: okMs.filter((x) => x > LIVE_BUDGET_MS).length, criterion: failed.length === 0 && p95 !== null && p95 <= LIVE_BUDGET_MS ? "met" : "FAILED", stopReason };
    console.log(`[live-latency:run] ${JSON.stringify(live)}`);
    report.liveLatencyRun = live;
    expect.soft(failed.length, "failed model calls in the run").toBe(0);
    expect(p95 ?? Infinity).toBeLessThanOrEqual(LIVE_BUDGET_MS);
  });

  it("writes the aggregate PII-free report", async () => {
    report.usage = meter.snapshot();
    report.runMs = Date.now() - runStartedAt;
    report.providerTimeoutMs = PROVIDER_TIMEOUT_MS;
    // Every call, in order: provider view (duration, result incl. timeout/schema failure) and each binding
    // attempt (actual completion time, outcome, actual neurons). Codes and numbers only, never content.
    report.stopReason = stopReason;
    report.requestFailures = requestFailures;
    report.providerCallLog = meter.calls;
    report.bindingCallLog = timedAi.calls;
    usageLine("total");
    // Latency screens other than the original 13-call run keep their own file, so earlier reports stay intact.
    await writeReport(SCOPE === "latency" && LATENCY_TOTAL_CALLS !== 13 ? REPORT_NAME.replace(/\.json$/, `-${LATENCY_TOTAL_CALLS}calls.json`) : REPORT_NAME, report);
  });
});
