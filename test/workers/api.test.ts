/** Health/readiness and the exact evaluator contract surface (Stage 1: defined, gated, NOT implemented). */
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { app } from "../../src/worker/index";

const SELF = () => (exports as unknown as { default: Fetcher }).default;
const enabled = () => ({ ...env, EVAL_API_ENABLED: "true" });
const post = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("health and readiness", () => {
  it("GET /api/health", async () => {
    const res = await SELF().fetch("http://x/api/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", stage: 1, llm_provider: "mock" });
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
  it("valid shapes are accepted (extra keys ignored) and honestly reported as NOT implemented", async () => {
    const c = await app.request("/api/eval/conversations", post({ awb: "A", tms_api_key: "k", extra: 1 }), enabled());
    expect(c.status).toBe(501);
    expect(await c.json()).toEqual({ error: { code: "NOT_IMPLEMENTED", message: expect.any(String) } });
    const m = await app.request("/api/eval/conversations/abc/messages", post({ text: "Yes, correct" }), enabled());
    expect(m.status).toBe(501);
    const bad = await app.request("/api/eval/conversations/abc/messages", post({ message: "hi" }), enabled());
    expect(bad.status).toBe(400);
  });
});
