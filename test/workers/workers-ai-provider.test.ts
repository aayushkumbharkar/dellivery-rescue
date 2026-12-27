/**
 * Stage 4: the evaluator API with LLM_PROVIDER=cloudflare-workers-ai (the real
 * CloudflareWorkersAIProvider in workerd) against a FAKE AI binding (no network, no account).
 * Proves: provider selection from env, the actual inputs handed to the binding carry no
 * PII (M6.1 PII capture), and a provider outage degrades to the deterministic classifier,
 * never to a write the customer did not confirm.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MockProvider } from "../../src/ai/mock-provider";
import type { LlmRequest } from "../../src/ai/provider";
import type { AiBinding } from "../../src/ai/workers-ai-provider";
import { FakeClock } from "../../src/domain/time/ist";
import type { ServiceDeps } from "../../src/worker/conversations/service";
import { configProblems, type AppEnv } from "../../src/worker/env";
import { createApp } from "../../src/worker/index";
import { FakeTmsApi } from "../support/fake-tms-api";
import { syntheticNdr } from "../support/fake-tms-http";
import { nextCounter, post, WED_10_IST } from "./support/eval-rig";

/** A fake AI binding: answers with the mock classifier's proposal; records every raw input. */
function fakeAi(mode: { down?: boolean } = {}) {
  const raw: string[] = [];
  const models: string[] = [];
  const inner = new MockProvider();
  const ai: AiBinding = {
    run: async (model, inputs) => {
      models.push(model);
      raw.push(JSON.stringify(inputs));
      if (mode.down) throw new Error("3040: Capacity temporarily exceeded");
      const msgs = inputs.messages as Array<{ content: string }>;
      const m = JSON.parse(msgs[1]!.content) as { reasonCode: LlmRequest["reasonCode"]; state: LlmRequest["state"]; languageHint: LlmRequest["languageHint"]; message: string };
      const { proposal } = await inner.propose({ conversationRef: "x", reasonCode: m.reasonCode, state: m.state, languageHint: m.languageHint, sanitizedText: m.message });
      return { choices: [{ message: { role: "assistant", content: JSON.stringify(proposal) }, finish_reason: "stop" }], usage: { prompt_tokens: 900, completion_tokens: 60 } };
    },
  };
  return { ai, raw, models };
}

function workersAiRig(llm: ReturnType<typeof fakeAi> | null, tenant = "tnt_stage4_wai") {
  const clock = new FakeClock(WED_10_IST);
  const api = new FakeTmsApi(clock);
  const logs: string[] = [];
  const deps: ServiceDeps = { clock, fetch: api.fetch, sleep: async () => undefined, logSink: (l) => logs.push(l), armTimers: false, lockWaitMs: 10_000 };
  const app = createApp(deps);
  const e = { ...env, EVAL_API_ENABLED: "true", EVAL_TENANT_ID: tenant, TMS_BASE_URL: "https://tms.fake.invalid", LLM_PROVIDER: "cloudflare-workers-ai", LLM_MODEL: "@cf/zai-org/glm-4.7-flash", AI: llm?.ai as unknown as Ai | undefined } as AppEnv;
  const key = `sk_test_FAKE_${crypto.randomUUID()}`;
  const start = async (awb: string) => {
    const r = await app.request("/api/eval/conversations", post({ awb, tms_api_key: key }), e);
    return { status: r.status, text: await r.text() };
  };
  const say = async (id: string, text: string) => {
    const r = await app.request(`/api/eval/conversations/${id}/messages`, post({ text }), e);
    return { status: r.status, text: await r.text() };
  };
  return { api, logs, e, key, start, say, app };
}

describe("LLM_PROVIDER=cloudflare-workers-ai through the evaluator API (fake AI binding)", () => {
  it("drives a verified reattempt with GLM-4.7-Flash selected; one model call per free-text turn", async () => {
    const llm = fakeAi();
    const r = workersAiRig(llm);
    const n = r.api.addNdr(syntheticNdr(nextCounter(), { customer: { name: "Synthetic Person", phone: "+919800000123", preferred_language: "en" } }));
    const s = await r.start(n.awb);
    expect(s.status).toBe(200);
    const id = (JSON.parse(s.text) as { conversation_id: string }).conversation_id;
    const t1 = await r.say(id, "please come tomorrow evening");
    expect(t1.status).toBe(200);
    expect(JSON.parse(t1.text)).toEqual({ messages: [{ text: expect.stringMatching(/evening/) }] });
    const t2 = await r.say(id, "Yes, correct");
    expect(JSON.parse(t2.text).messages[0].text).toMatch(/^Done/);
    expect(r.api.writes().map((w) => w.actionType)).toEqual(["reattempt"]);
    expect(llm.raw).toHaveLength(1); // the bare confirmation is deterministic: no model call
    expect(llm.models).toEqual(["@cf/zai-org/glm-4.7-flash"]);
  });

  it("PII capture: the raw inputs handed to the binding carry no name, phone, address, landmark or PIN", async () => {
    const llm = fakeAi();
    const r = workersAiRig(llm, "tnt_stage4_wai_pii");
    const sentinel = { name: "Sentinelkumar Zorawar", phone: "+919000012345", line1: "12 Sentinel Towers, Synthetic Lane", landmark: "Zebra Fountain", city: "Sentinelpur", pincode: "560099" };
    const n = r.api.addNdr(
      syntheticNdr(nextCounter(), {
        customer: { name: sentinel.name, phone: sentinel.phone, preferred_language: "en" },
        address: { line1: sentinel.line1, landmark: sentinel.landmark, city: sentinel.city, pincode: sentinel.pincode },
      }),
    );
    const id = (JSON.parse((await r.start(n.awb)).text) as { conversation_id: string }).conversation_id;
    const turns = [
      "This is Sentinelkumar Zorawar, call me on 9000012345 and come tomorrow morning",
      "Deliver to 12 Sentinel Towers, Synthetic Lane near Zebra Fountain 560099",
      "my number is +91 90000 12345, I am Sentinelkumar",
      "come day after tomorrow afternoon to Sentinelpur",
    ];
    for (const t of turns) expect((await r.say(id, t)).status).toBe(200);
    expect(llm.raw.length).toBeGreaterThan(0);
    const values = ["Sentinelkumar", "Zorawar", "9000012345", "90000 12345", "Sentinel Towers", "Synthetic Lane", "Zebra Fountain", "560099", "Sentinelpur"];
    for (const body of llm.raw) for (const v of values) expect(body, `provider input leaked ${v}`).not.toContain(v);
    for (const line of r.logs) for (const v of values) expect(line).not.toContain(v);
  });

  it("provider outage: the turn still answers from the deterministic classifier; nothing executes without a bare confirmation", async () => {
    const llm = fakeAi({ down: true });
    const r = workersAiRig(llm, "tnt_stage4_wai_down");
    const n = r.api.addNdr(syntheticNdr(nextCounter(), { customer: { name: "Synthetic Person", phone: "+919800000124", preferred_language: "en" } }));
    const id = (JSON.parse((await r.start(n.awb)).text) as { conversation_id: string }).conversation_id;
    const t1 = await r.say(id, "come tomorrow evening");
    expect(t1.status).toBe(200);
    expect(JSON.parse(t1.text).messages[0].text).toMatch(/evening/);
    expect(llm.raw.length).toBeGreaterThanOrEqual(1);
    expect(llm.raw.length).toBeLessThanOrEqual(2); // one retry at most
    expect(r.api.writes()).toHaveLength(0);
  });

  it("selected without an AI binding: readiness names AI and turns answer 503, never a silent mock", async () => {
    const r = workersAiRig(null, "tnt_stage4_wai_nobinding");
    expect(configProblems({ ...r.e, AI: undefined })).toContain("AI");
    const n = r.api.addNdr(syntheticNdr(nextCounter(), {}));
    const res = await r.app.request("/api/eval/conversations", post({ awb: n.awb, tms_api_key: r.key }), { ...r.e, AI: undefined } as AppEnv);
    expect(res.status).toBe(503);
    expect(configProblems({ ...r.e, LLM_PROVIDER: "anthropic" })).toContain("LLM_PROVIDER");
  });
});
