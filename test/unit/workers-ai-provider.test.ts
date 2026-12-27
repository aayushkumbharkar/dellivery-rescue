/**
 * Stage 4: CloudflareWorkersAIProvider against a FAKE AI binding (no network, no account).
 * Covers the request shape (model, JSON mode, no reasoning, customer text as data),
 * parsing of both response shapes, every failure path the gateway must see as
 * provider_error or invalid_output, and the PII capture boundary on the actual
 * inputs handed to the binding (M6.1).
 */
import { describe, expect, it, vi } from "vitest";
import { LlmGateway } from "../../src/ai/gateway";
import type { LlmRequest } from "../../src/ai/provider";
import { CloudflareWorkersAIProvider, errorCode, parseCompletion, PROPOSAL_JSON_SCHEMA, SYSTEM_PROMPT, WORKERS_AI_DEFAULT_MODEL, WORKERS_AI_TIMEOUT_MS, type AiBinding } from "../../src/ai/workers-ai-provider";

const req: LlmRequest = { conversationRef: "conv_ref_1", reasonCode: "CUSTOMER_NOT_REACHABLE", state: "awaiting_reply", languageHint: "en", sanitizedText: "come tomorrow evening" };
const proposal = { intent: "reattempt", language: "en", script: "latin", dayRef: "tomorrow", slot: "evening", fieldRefs: null, confidence: 0.92 };

interface Call {
  model: string;
  inputs: Record<string, unknown>;
  raw: string;
}

function fakeAi(reply: (n: number) => unknown | Promise<unknown>) {
  const calls: Call[] = [];
  const ai: AiBinding = {
    run: async (model, inputs) => {
      calls.push({ model, inputs, raw: JSON.stringify(inputs) });
      return reply(calls.length);
    },
  };
  return { ai, calls };
}

const completion = (content: unknown, finish_reason: string | null = "stop") => ({
  id: "chatcmpl-fake",
  object: "chat.completion",
  model: WORKERS_AI_DEFAULT_MODEL,
  choices: [{ index: 0, message: { role: "assistant", content }, finish_reason }],
  usage: { prompt_tokens: 812, completion_tokens: 64, total_tokens: 876 },
});
const ok = (p: unknown = proposal) => completion(JSON.stringify(p));
const provider = (ai: AiBinding, o: { maxRetries?: number; timeoutMs?: number } = {}) => new CloudflareWorkersAIProvider({ ai, maxRetries: o.maxRetries ?? 0, timeoutMs: o.timeoutMs ?? 2_000 });

describe("CloudflareWorkersAIProvider: request", () => {
  it("one binding call: GLM-4.7-Flash, frozen system prompt, JSON mode with the proposal schema, reasoning off", async () => {
    const { ai, calls } = fakeAi(() => ok());
    const out = await provider(ai).propose(req);
    expect(out).toEqual({ proposal, usage: { inputTokens: 812, outputTokens: 64 } });
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.model).toBe("@cf/zai-org/glm-4.7-flash");
    expect(c.inputs.response_format).toEqual({ type: "json_schema", json_schema: PROPOSAL_JSON_SCHEMA });
    expect(c.inputs.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(c.inputs.temperature).toBe(0);
    for (const k of ["tools", "functions", "stream"]) expect(c.inputs).not.toHaveProperty(k);
    const msgs = c.inputs.messages as Array<{ role: string; content: string }>;
    expect(msgs.map((m) => m.role)).toEqual(["system", "user"]);
    expect(msgs[0]!.content).toBe(SYSTEM_PROMPT);
    // The customer text travels as a JSON string field (data), with only the sanitized context.
    expect(JSON.parse(msgs[1]!.content)).toEqual({ reasonCode: "CUSTOMER_NOT_REACHABLE", state: "awaiting_reply", languageHint: "en", message: "come tomorrow evening" });
    expect(c.raw).not.toContain("conv_ref_1"); // the opaque reference is not needed by the model
  });

  it("the JSON schema is a closed object with exactly the proposal's seven keys", () => {
    const s = PROPOSAL_JSON_SCHEMA as { type: string; additionalProperties: boolean; required: string[]; properties: Record<string, unknown> };
    expect(s.type).toBe("object");
    expect(s.additionalProperties).toBe(false);
    expect(Object.keys(s.properties).sort()).toEqual(["confidence", "dayRef", "fieldRefs", "intent", "language", "script", "slot"]);
    expect([...s.required].sort()).toEqual(["confidence", "dayRef", "fieldRefs", "intent", "language", "script", "slot"]);
    expect(PROPOSAL_JSON_SCHEMA).not.toHaveProperty("$schema");
  });

  // D4-7: prompt corrections after the Granite gold sample (generic rules; no gold text or ids).
  it("prompt: discount_demand is language-independent, covers conditional acceptance and outranks prepaid", () => {
    const line = SYSTEM_PROMPT.split("\n").find((l) => l.startsWith("- discount_demand:"))!;
    expect(line).toBeDefined();
    // The same generic discount/refund words the deterministic lexicon already knows (mock-provider.ts), in each supported script.
    for (const w of ["छूट", "रिफंड", "தள்ளுபடி", "ரீஃபண்ட்"]) expect(line).toContain(w);
    expect(line).toMatch(/any language/);
    expect(line).toMatch(/only if/);
    const prepaid = SYSTEM_PROMPT.split("\n").find((l) => l.startsWith("- prepaid:"))!;
    expect(prepaid).toMatch(/payment method/);
    expect(SYSTEM_PROMPT).toMatch(/Agreeing to accept or buy the parcel is not prepaid/);
  });

  // The D4-7 dayRef rewrite (day_after listed first) was reverted: live run 2 showed Granite then answered day_after for every reattempt.
  it("prompt: the dayRef line is the original (run-1) wording", () => {
    const line = SYSTEM_PROMPT.split("\n").find((l) => l.startsWith("dayRef"))!;
    expect(line).toBe('dayRef (reattempt only, else null): "today"; "tomorrow" (also "next day", "kal" meaning tomorrow, "कल", "நாளை"); "day_after" (day after tomorrow, "parso", "परसों"); "unspecified" when no day is given or the day is anything else (a weekday name, a date).');
  });

  it("LLM_MODEL overrides the model; constructing without a binding throws", async () => {
    const { ai, calls } = fakeAi(() => ok());
    await new CloudflareWorkersAIProvider({ ai, model: "@cf/other/model", maxRetries: 0 }).propose(req);
    expect(calls[0]!.model).toBe("@cf/other/model");
    expect(() => new CloudflareWorkersAIProvider({ ai: undefined as unknown as AiBinding })).toThrow(/AI binding/);
  });
});

describe("CloudflareWorkersAIProvider: responses", () => {
  it("accepts the legacy { response } shape, as a string or an already-parsed object", async () => {
    const a = fakeAi(() => ({ response: JSON.stringify(proposal), usage: { prompt_tokens: 5, completion_tokens: 6 } }));
    expect((await provider(a.ai).propose(req)).proposal).toEqual(proposal);
    const b = fakeAi(() => ({ response: proposal }));
    expect(await provider(b.ai).propose(req)).toEqual({ proposal, usage: { inputTokens: 0, outputTokens: 0 } });
  });

  it.each([
    ["truncated (finish_reason length)", completion(JSON.stringify(proposal).slice(0, 20), "length")],
    ["non-JSON content", completion("Sure! The intent is reattempt.")],
    ["empty content", completion("")],
    ["null content", completion(null)],
    ["no choices", { choices: [] }],
    ["nothing", null],
  ])("%s -> throws -> the gateway reports provider_error", async (_n, reply) => {
    const { ai } = fakeAi(() => reply);
    const r = await new LlmGateway(provider(ai)).propose({ ...req, withheld: false, sensitiveValues: [] });
    expect(r).toEqual({ kind: "provider_error" });
  });

  it("an off-schema proposal (unknown intent, extra key) is invalid_output, never acted on", async () => {
    for (const bad of [{ ...proposal, intent: "issue_refund" }, { ...proposal, action: "write" }, { ...proposal, confidence: 7 }]) {
      const { ai } = fakeAi(() => ok(bad));
      expect(await new LlmGateway(provider(ai)).propose({ ...req, withheld: false, sensitiveValues: [] })).toEqual({ kind: "invalid_output" });
    }
  });

  it("a valid proposal passes the gateway as ok with provider and model names", async () => {
    const { ai } = fakeAi(() => ok());
    const r = await new LlmGateway(provider(ai)).propose({ ...req, withheld: false, sensitiveValues: [] });
    expect(r).toMatchObject({ kind: "ok", provider: "cloudflare-workers-ai", model: "@cf/zai-org/glm-4.7-flash", proposal });
  });
});

describe("CloudflareWorkersAIProvider: failures", () => {
  it("a transient binding error is retried once, then succeeds", async () => {
    const { ai, calls } = fakeAi((n) => {
      if (n === 1) throw new Error("3040: Capacity temporarily exceeded, please try again.");
      return ok();
    });
    expect((await provider(ai, { maxRetries: 1 }).propose(req)).proposal).toEqual(proposal);
    expect(calls).toHaveLength(2);
  });

  it("persistent errors: at most 1 + maxRetries calls, then an error carrying the code only", async () => {
    const { ai, calls } = fakeAi(() => {
      throw new Error("4006: you have used up your daily free allocation of 10,000 neurons; secret come tomorrow evening");
    });
    const err = await provider(ai, { maxRetries: 1 })
      .propose(req)
      .then(() => new Error("resolved"), (e: unknown) => e as Error);
    expect(calls).toHaveLength(2);
    expect(err.message).toBe("workers-ai proposal unusable: ai_4006");
    expect(err.message).not.toContain("tomorrow");
  });

  it("a hung binding times out within the bound and is not retried", async () => {
    const { ai, calls } = fakeAi(() => new Promise(() => undefined));
    const t0 = Date.now();
    const err = await provider(ai, { maxRetries: 1, timeoutMs: 50 })
      .propose(req)
      .then(() => new Error("resolved"), (e: unknown) => e as Error);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(err.message).toMatch(/timeout/);
    expect(calls).toHaveLength(1);
  });

  it("the production (customer-response) timeout is exactly 10 s when none is given", async () => {
    expect(WORKERS_AI_TIMEOUT_MS).toBe(10_000);
    vi.useFakeTimers();
    try {
      const { ai } = fakeAi(() => new Promise(() => undefined));
      let settled: string | undefined;
      void new CloudflareWorkersAIProvider({ ai, maxRetries: 0 }).propose(req).then(
        () => (settled = "resolved"),
        (e: unknown) => (settled = (e as Error).message),
      );
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe("workers-ai proposal unusable: timeout");
    } finally {
      vi.useRealTimers();
    }
  });

  it("errorCode keeps a 4-digit code or the class name, nothing else", () => {
    expect(errorCode(new Error("3040: Capacity"))).toBe("ai_3040");
    expect(errorCode(new TypeError("fetch failed for come tomorrow"))).toBe("TypeError");
    expect(errorCode("x")).toBe("unknown");
  });
});

describe("other Workers AI candidates (same prompt, input and schema)", () => {
  it("Llama 3.1 8B gets the identical prompt, input and JSON schema, without GLM's reasoning switch", async () => {
    const glm = fakeAi(() => ok());
    const llama = fakeAi(() => ({ response: proposal, usage: { prompt_tokens: 650, completion_tokens: 40, total_tokens: 690 } }));
    await provider(glm.ai).propose(req);
    const out = await new CloudflareWorkersAIProvider({ ai: llama.ai, model: "@cf/meta/llama-3.1-8b-instruct", maxRetries: 0 }).propose(req);
    expect(out).toEqual({ proposal, usage: { inputTokens: 650, outputTokens: 40 } });
    const g = glm.calls[0]!.inputs;
    const l = llama.calls[0]!.inputs;
    expect(llama.calls[0]!.model).toBe("@cf/meta/llama-3.1-8b-instruct");
    expect(l).not.toHaveProperty("chat_template_kwargs");
    expect(g.chat_template_kwargs).toEqual({ enable_thinking: false });
    const { chat_template_kwargs: _drop, ...gRest } = g;
    expect(l).toEqual(gRest);
  });
});

describe("usage: actual neurons", () => {
  it("carries usage.neurons as reported by Workers AI", () => {
    const out = parseCompletion({ ...ok(), usage: { prompt_tokens: 714, completion_tokens: 37, total_tokens: 751, neurons: 5.273799896240234 } });
    expect(out.usage).toEqual({ inputTokens: 714, outputTokens: 37, neurons: 5.273799896240234 });
  });

  it("omits neurons when the response does not report them (never estimated here)", () => {
    expect(parseCompletion(ok()).usage).toEqual({ inputTokens: 812, outputTokens: 64 });
    expect(parseCompletion({ ...ok(), usage: { prompt_tokens: 1, completion_tokens: 1, neurons: "5" } }).usage).not.toHaveProperty("neurons");
  });
});

describe("PII capture on the binding inputs (M6.1)", () => {
  const sensitive = ["Sentinelkumar Zorawar", "9000012345", "12 Sentinel Towers", "Zebra Fountain", "560099"];

  it("a raw value in the text is blocked before the binding is called", async () => {
    const { ai, calls } = fakeAi(() => ok());
    const r = await new LlmGateway(provider(ai)).propose({ ...req, sanitizedText: "call 9000012345 tomorrow", withheld: false, sensitiveValues: sensitive });
    expect(r.kind).toBe("blocked_privacy");
    expect(calls).toHaveLength(0);
  });

  it("withheld text never reaches the binding", async () => {
    const { ai, calls } = fakeAi(() => ok());
    const r = await new LlmGateway(provider(ai)).propose({ ...req, withheld: true, sensitiveValues: sensitive });
    expect(r).toEqual({ kind: "skipped_withheld" });
    expect(calls).toHaveLength(0);
  });

  it("tokenized text goes out with placeholders only", async () => {
    const { ai, calls } = fakeAi(() => ok({ ...proposal, intent: "address_update", dayRef: null, slot: null, fieldRefs: { line1: "⟦LINE1_1⟧", landmark: "⟦LANDMARK_1⟧", pincode: "⟦PIN_1⟧" } }));
    const r = await new LlmGateway(provider(ai)).propose({ ...req, sanitizedText: "deliver to ⟦LINE1_1⟧ near ⟦LANDMARK_1⟧ ⟦PIN_1⟧", withheld: false, sensitiveValues: sensitive });
    expect(r.kind).toBe("ok");
    for (const v of sensitive) expect(calls[0]!.raw).not.toContain(v);
  });
});
