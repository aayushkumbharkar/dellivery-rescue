/** Health/readiness and the evaluator contract surface: gate, validation, R4 config, error shapes (behaviour: eval-api.test.ts). */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { app, createApp } from "../../src/worker/index";

const SELF = () => (exports as unknown as { default: Fetcher }).default;
const enabled = () => ({ ...env, EVAL_API_ENABLED: "true", EVAL_TENANT_ID: "tnt_eval_api_test" });
const post = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("health and readiness", () => {
  it("GET /api/health", async () => {
    const res = await SELF().fetch("http://x/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", stage: 3, llm_provider: "mock" });
  });
  it("GET /api/ready checks D1 + config and reports names only", async () => {
    const res = await SELF().fetch("http://x/api/ready");
    const body = (await res.json()) as { ready: boolean; checks: Record<string, boolean>; missing_or_invalid_config: string[] };
    expect(res.status).toBe(200);
    expect(body.ready).toBe(true);
    expect(body.checks.database).toBe(true);
    const bad = await app.request("/api/ready", {}, { ...env, IDENTITY_HMAC_KEY: "replace-with-base64-32-bytes" });
    expect(bad.status).toBe(503);
    const badBody = await bad.text();
    expect(badBody).toContain("IDENTITY_HMAC_KEY");
    expect(badBody).not.toContain("replace-with-base64-32-bytes");
  });
});

describe("evaluator API gate", () => {
  it("does not exist unless EVAL_API_ENABLED is exactly 'true'", async () => {
    const res = await SELF().fetch("http://x/api/eval/conversations", post({ awb: "A", tms_api_key: "k" }));
    expect(res.status).toBe(404);
    for (const v of ["TRUE", "1", "yes", ""]) {
      const r = await app.request("/api/eval/conversations", post({ awb: "A", tms_api_key: "k" }), { ...env, EVAL_API_ENABLED: v });
      expect(r.status, v).toBe(404);
    }
  });
});

describe("evaluator request contract (enabled)", () => {
  it.each([
    ["missing tms_api_key", { awb: "A" }],
    ["missing awb", { tms_api_key: "k" }],
    ["empty awb", { awb: "  ", tms_api_key: "k" }],
    ["wrong type", { awb: 1, tms_api_key: "k" }],
    ["not json", "{"],
  ])("POST /conversations: %s -> 400", async (_n, body) => {
    const r = await app.request("/api/eval/conversations", post(body), enabled());
    expect(r.status).toBe(400);
  });
  it("never echoes the bearer key in an error", async () => {
    const r = await app.request("/api/eval/conversations", post({ awb: 5, tms_api_key: "sk_secret_value_123" }), enabled());
    expect(await r.text()).not.toContain("sk_secret_value_123");
  });
  it("valid shapes are accepted (extra keys ignored); an unreachable TMS is a 503, never a fake success", async () => {
    const offline = createApp({ fetch: (async () => Promise.reject(new TypeError("network"))) as typeof fetch, sleep: async () => undefined });
    const c = await offline.request("/api/eval/conversations", post({ awb: "A", tms_api_key: "k_unreachable", extra: 1 }), enabled());
    expect(c.status).toBe(503);
    expect(await c.json()).toEqual({ error: { code: "TMS_UNAVAILABLE", message: expect.any(String) } });
    const unknown = await app.request(`/api/eval/conversations/cv_${"A".repeat(22)}/messages`, post({ text: "Yes, correct" }), enabled());
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: { code: "CONVERSATION_NOT_FOUND", message: expect.any(String) } });
    const malformedId = await app.request("/api/eval/conversations/abc/messages", post({ text: "hi" }), enabled());
    expect(malformedId.status).toBe(404);
    const bad = await app.request(`/api/eval/conversations/cv_${"A".repeat(22)}/messages`, post({ message: "hi" }), enabled());
    expect(bad.status).toBe(400);
    const long = await app.request(`/api/eval/conversations/cv_${"A".repeat(22)}/messages`, post({ text: "x".repeat(4001) }), enabled());
    expect(long.status).toBe(400);
  });
  it("R4: enabled without a valid, distinct EVAL_TENANT_ID is CONFIG_INVALID (no fallback tenant)", async () => {
    for (const v of [undefined, "", "x", "has space"]) {
      const r = await app.request("/api/eval/conversations", post({ awb: "A", tms_api_key: "k" }), { ...env, EVAL_API_ENABLED: "true", EVAL_TENANT_ID: v });
      expect(r.status, String(v)).toBe(503);
      expect(await r.json()).toEqual({ error: { code: "CONFIG_INVALID", message: expect.any(String) } });
    }
    const same = await app.request("/api/eval/conversations", post({ awb: "A", tms_api_key: "k" }), { ...env, EVAL_API_ENABLED: "true", EVAL_TENANT_ID: "tnt_same", TMS_TENANT_ID: "tnt_same" });
    expect(same.status).toBe(503);
    const ready = await app.request("/api/ready", {}, { ...env, EVAL_API_ENABLED: "true", EVAL_TENANT_ID: undefined });
    expect(ready.status).toBe(503);
    expect(await ready.text()).toContain("EVAL_TENANT_ID");
  });
});
