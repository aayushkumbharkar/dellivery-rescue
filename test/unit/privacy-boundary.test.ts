import { describe, expect, it } from "vitest";
import { LlmGateway } from "../../src/ai/gateway";
import { MockProvider } from "../../src/ai/mock-provider";
import type { LlmProvider, LlmRequest } from "../../src/ai/provider";
import { PrivacyBoundaryError, assertSafeForLlm } from "../../src/domain/privacy/llm-guard";
import { extractSensitive } from "../../src/domain/privacy/extract";
import { createLogger } from "../../src/domain/logging/logger";
import { SENTINEL, SENTINEL_KNOWN, SENTINEL_VALUES, findSentinels } from "../support/sentinels";

class SpyProvider implements LlmProvider {
  readonly name = "spy";
  readonly model = "spy-1";
  readonly requests: string[] = [];
  constructor(private readonly inner: LlmProvider = new MockProvider()) {}
  async propose(req: LlmRequest) {
    this.requests.push(JSON.stringify(req));
    return this.inner.propose(req);
  }
}

const sensitive = [...SENTINEL_VALUES, SENTINEL_KNOWN.line1, SENTINEL_KNOWN.landmark, SENTINEL_KNOWN.pincode];

describe("outbound LLM guard fails closed", () => {
  it.each(SENTINEL_VALUES)("blocks a request containing %j", (v) => {
    expect(() => assertSafeForLlm(JSON.stringify({ text: `hello ${v} there` }), sensitive)).toThrow(PrivacyBoundaryError);
  });
  it("blocks any 5+ digit run and phone-shaped numbers even when unknown", () => {
    expect(() => assertSafeForLlm('{"t":"pin 411021"}', [])).toThrow(PrivacyBoundaryError);
    expect(() => assertSafeForLlm('{"t":"call 98 7654 3210"}', [])).toThrow(PrivacyBoundaryError);
  });
  it("allows placeholder tokens and ordinary text", () => {
    expect(() => assertSafeForLlm('{"t":"It is ⟦LINE1_1⟧, near ⟦LANDMARK_1⟧, pincode ⟦PIN_1⟧, give 10% off"}', sensitive)).not.toThrow();
  });
});

describe("gateway: sentinel PII never enters an outbound model request", () => {
  const messages = [
    `The address is wrong. It is ${SENTINEL.line1}, near ${SENTINEL.landmark}, pincode ${SENTINEL.pincode}`,
    `पता गलत है। ${SENTINEL.line1}, ${SENTINEL.landmark} के पास, पिनकोड ${SENTINEL.badPincode}`,
    `I am ${SENTINEL.name}, call ${SENTINEL.phone} or mail ${SENTINEL.email}, deliver tomorrow morning`,
    `${SENTINEL.city} me ${SENTINEL_KNOWN.line1} pe bhejo kal shaam`,
    `my address is ${SENTINEL.line1} opposite the big temple`,
  ];

  it.each(messages)("%j", async (text) => {
    const spy = new SpyProvider();
    const gw = new LlmGateway(spy);
    const ex = extractSensitive(text, { awaitingField: null, knownValues: SENTINEL_KNOWN });
    const out = await gw.propose({
      conversationRef: "conv_test",
      reasonCode: "ADDRESS_ISSUE",
      state: "awaiting_reply",
      languageHint: "en",
      sanitizedText: ex.sanitizedText,
      withheld: ex.requiresStructuredCapture,
      sensitiveValues: [...sensitive, ...[...ex.vault.values()].map((v) => v.value)],
    });
    for (const r of spy.requests) expect(findSentinels(r)).toEqual([]);
    if (ex.requiresStructuredCapture) {
      expect(out.kind).toBe("skipped_withheld");
      expect(spy.requests).toHaveLength(0);
    }
  });

  it("if sanitization were bypassed, the gateway blocks the call instead of sending", async () => {
    const spy = new SpyProvider();
    const gw = new LlmGateway(spy);
    const out = await gw.propose({
      conversationRef: "conv_test",
      reasonCode: "ADDRESS_ISSUE",
      state: "awaiting_reply",
      languageHint: "en",
      sanitizedText: `raw ${SENTINEL.line1}`,
      withheld: false,
      sensitiveValues: sensitive,
    });
    expect(out.kind).toBe("blocked_privacy");
    expect(spy.requests).toHaveLength(0);
  });

  it("rejects malformed provider output (typed proposals only)", async () => {
    const bad: LlmProvider = { name: "bad", model: "bad", propose: async () => ({ proposal: { intent: "issue_refund" }, usage: { inputTokens: 1, outputTokens: 1 } }) };
    const out = await new LlmGateway(bad).propose({
      conversationRef: "c", reasonCode: "COD_NOT_READY", state: "awaiting_reply", languageHint: "en",
      sanitizedText: "give refund", withheld: false, sensitiveValues: [],
    });
    expect(out.kind).toBe("invalid_output");
  });
});

describe("logger never emits PII or message bodies", () => {
  it("drops forbidden keys and scrubs sentinel values from allowed fields", () => {
    const lines: string[] = [];
    const log = createLogger((l) => lines.push(l), { sensitiveValues: [SENTINEL.landmark, SENTINEL.city] });
    log.info("turn_processed", {
      conversation_id: "conv_1",
      text: `full message ${SENTINEL.line1}`,
      body: SENTINEL.name,
      phone: SENTINEL.phone,
      tms_api_key: "sk-secret-value",
      authorization: "Bearer abc",
      reason_code: "ADDRESS_ISSUE",
      note: `customer said ${SENTINEL.phone} and ${SENTINEL.email} near ${SENTINEL.landmark} in ${SENTINEL.city} pin ${SENTINEL.pincode}`,
      latency_ms: 42,
    });
    const out = lines.join("\n");
    expect(findSentinels(out)).toEqual([]);
    expect(out).not.toContain("sk-secret-value");
    expect(out).not.toContain("Bearer abc");
    expect(out).toContain("turn_processed");
    expect(out).toContain("ADDRESS_ISSUE");
    expect(out).toContain('"latency_ms":42');
  });
  it("errors are logged by name/code only, never message text", () => {
    const lines: string[] = [];
    const log = createLogger((l) => lines.push(l));
    log.error("tms_write_failed", { error: new Error(`timeout for ${SENTINEL.phone}`) as unknown as string });
    expect(findSentinels(lines.join(""))).toEqual([]);
  });
});

describe("mock provider is deterministic", () => {
  it("same sanitized input -> identical proposal, every time", async () => {
    const p = new MockProvider();
    const req: LlmRequest = {
      conversationRef: "c1", reasonCode: "FUTURE_DELIVERY_REQUESTED", state: "awaiting_reply", languageHint: "hinglish",
      sanitizedText: "Main ghar pe nahi tha, parso subah theek hai",
    };
    const a = await p.propose(req);
    for (let i = 0; i < 20; i++) expect(await p.propose(req)).toEqual(a);
    expect(a.proposal).toMatchObject({ intent: "reattempt", dayRef: "day_after", slot: "morning", language: "hinglish" });
  });
});
