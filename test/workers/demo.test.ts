/** Public demo: synthetic cases in their own tenant, against the simulated TMS only. */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEMO_TENANT_ID, deploymentTenantId, evalTenantId } from "../../src/worker/config/tenants";
import type { AppEnv } from "../../src/worker/env";
import { createApp } from "../../src/worker/index";
import { DEMO_CASES_PER_HOUR } from "../../src/worker/routes/demo";

const e = { ...(env as unknown as AppEnv), DEMO_ENABLED: "true", EVAL_API_ENABLED: "true", EVAL_TENANT_ID: "tnt_demo_test_eval" };
const app = createApp({ armTimers: false });
const post = (path: string, body: unknown, token?: string) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }, e);
async function chat(reason: string, language = "en") {
  const res = await post("/api/demo/chats", { reason, language });
  expect(res.status).toBe(201);
  const b = (await res.json()) as { awb: string; path: string };
  const token = b.path.split("#")[1]!;
  const say = async (text: string) => {
    const r = await post("/api/chat/messages", { text }, token);
    expect(r.status).toBe(200);
    return r.json();
  };
  return { awb: b.awb, say };
}
const caseOf = (awb: string) => env.DB.prepare("SELECT c.tenant_id, c.status, c.outcome, s.opted_out FROM ndr_cases c JOIN shipments s ON s.id = c.shipment_id WHERE s.awb = ?").bind(awb).first();
const actions = async (awb: string) => (await env.DB.prepare("SELECT action_type, status FROM shipment_actions WHERE awb = ?").bind(awb).all()).results;

const network = vi.fn(() => Promise.reject(new Error("no network in the demo")));
beforeEach(() => {
  network.mockClear();
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe("public demo", () => {
  it("runs a chat to a verified booking in the demo tenant without any network request", async () => {
    const c = await chat("CUSTOMER_NOT_REACHABLE");
    // On a Saturday tomorrow is a Sunday, which is refused; the day after is not.
    const sunday = new Date(Date.now() + 19_800_000).getUTCDay() === 6;
    await c.say(sunday ? "please come day after tomorrow evening" : "please come tomorrow evening");
    expect(await actions(c.awb)).toEqual([]);
    await c.say("yes");
    expect(await actions(c.awb)).toEqual([{ action_type: "reattempt", status: "verified" }]);
    expect(await caseOf(c.awb)).toMatchObject({ tenant_id: DEMO_TENANT_ID, status: "resolved" });
    expect(await c.say("thanks")).toMatchObject({ demo: true }); // the page labels it as simulated
  });

  it("STOP is recorded and later messages write nothing", async () => {
    const c = await chat("CUSTOMER_REFUSED", "hi");
    await c.say("STOP");
    await c.say("कल सुबह आइए");
    expect(await actions(c.awb)).toEqual([{ action_type: "opt_out", status: "verified" }]);
    expect(await caseOf(c.awb)).toMatchObject({ opted_out: 1 });
  });

  it("the demo key opens nothing through the evaluator API", async () => {
    const c = await chat("COD_NOT_READY");
    const res = await post("/api/eval/conversations", { awb: c.awb, tms_api_key: "demo_simulated_tms" });
    expect(res.status).toBe(409);
  });

  it("can leave a case without a chat, checks its input, is bounded and is off by default", async () => {
    const open = await post("/api/demo/chats", { reason: "ADDRESS_ISSUE", language: "ta", startChat: false });
    expect(await caseOf(((await open.json()) as { awb: string }).awb)).toMatchObject({ status: "open" });
    expect((await post("/api/demo/chats", { reason: "X", language: "en" })).status).toBe(400);
    expect((await app.request("/api/demo/chats", { method: "POST" }, { ...e, DEMO_ENABLED: undefined } as AppEnv)).status).toBe(404);
    await env.DB.prepare(
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
       INSERT INTO ndr_cases (id, tenant_id, shipment_id, ndr_id, attempt_no, reason_code, attempted_at, source, content_hash, status, created_at, updated_at)
       SELECT 'case_cap_' || i, tenant_id, id, 'cap_' || i, i + 1, 'ADDRESS_ISSUE', 'x', 'poll', ?, 'open', ?, ? FROM n, (SELECT id, tenant_id FROM shipments WHERE tenant_id = ? LIMIT 1)`,
    ).bind(DEMO_CASES_PER_HOUR, "0".repeat(64), Date.now(), Date.now(), DEMO_TENANT_ID).run();
    expect((await post("/api/demo/chats", { reason: "ADDRESS_ISSUE", language: "en" })).status).toBe(429);
  });

  it("the demo tenant cannot be configured as the production or evaluator tenant", () => {
    expect(deploymentTenantId({ TMS_TENANT_ID: DEMO_TENANT_ID })).toBeNull();
    expect(evalTenantId({ EVAL_TENANT_ID: DEMO_TENANT_ID })).toBeNull();
  });
});
