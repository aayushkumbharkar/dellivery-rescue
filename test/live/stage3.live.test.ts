/**
 * Stage 3 LIVE sandbox verification of the evaluator API (opt-in: npm run test:live).
 *
 * The real Worker app (createApp) runs in workerd with local D1 + Durable Objects and
 * talks to the LIVE sandbox TMS with the existing sandbox tenant's key. Small subset:
 *  - writes ONLY on synthetic NDRs created by this run (AWB asserted before each write turn);
 *  - seeded / previously-closed NDRs are only READ (closed-case suppression);
 *  - the key is never printed; evidence is counts, codes and shapes only.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { systemClock } from "../../src/domain/time/ist";
import { CreateConversationResponseSchema, PostMessageResponseSchema } from "../../src/shared/contracts/eval";
import { HttpTmsClient } from "../../src/tms/http-client";
import type { ServiceDeps } from "../../src/worker/conversations/service";
import type { AppEnv } from "../../src/worker/env";
import { createApp } from "../../src/worker/index";
import { DurableRateGate, keyGateStub } from "../../src/worker/tms/durable-rate-gate";

const KEY = env.LIVE_TMS_API_KEY;
const BASE = env.LIVE_TMS_BASE_URL;
const EVAL_TENANT = `live_s3_${env.LIVE_TMS_TENANT_ID.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
const created = new Set<string>();
const requests: { method: string; route: string; status: number; keyMatches: boolean }[] = [];
const evidence: Record<string, unknown> = {};

function routeOf(u: string): string {
  const p = new URL(u);
  return p.pathname.replace(/\/v1\/shipments\/[^/]+/, "/v1/shipments/{awb}").replace(/\/v1\/pincodes\/[^/]+/, "/v1/pincodes/{p}") + (p.searchParams.has("awb") ? "?awb" : "");
}

/** Records route/status and whether the bearer was the sandbox key (a boolean, never the key). */
const countingFetch: typeof fetch = async (input, init) => {
  const res = await fetch(input, init);
  const auth = new Headers(init?.headers).get("authorization");
  requests.push({ method: init?.method ?? "GET", route: routeOf(String(input)), status: res.status, keyMatches: auth === `Bearer ${KEY}` });
  return res;
};
const posts = () => requests.filter((r) => r.method === "POST" && r.route.startsWith("/v1/shipments/")).length;

const deps: ServiceDeps = { clock: systemClock, fetch: countingFetch, logSink: () => undefined, lockWaitMs: 30_000 };
const app = createApp(deps);
const e = () => ({ ...env, EVAL_API_ENABLED: "true", EVAL_TENANT_ID: EVAL_TENANT, TMS_BASE_URL: BASE }) as AppEnv;
const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function start(awb: string) {
  const r = await app.request("/api/eval/conversations", post({ awb, tms_api_key: KEY }), e());
  const json = await r.json();
  return { status: r.status, parsed: CreateConversationResponseSchema.safeParse(json), raw: json as Record<string, unknown> };
}
async function say(id: string, text: string) {
  const r = await app.request(`/api/eval/conversations/${id}/messages`, post({ text }), e());
  const json = await r.json();
  const p = PostMessageResponseSchema.safeParse(json);
  return { status: r.status, ok: p.success, texts: p.success ? p.data.messages.map((m) => m.text) : [] };
}

async function client() {
  const { stub } = await keyGateStub(env.TMS_KEY_GATE, env.IDENTITY_HMAC_KEY!, KEY);
  return new HttpTmsClient({ baseUrl: BASE, apiKey: KEY, gate: new DurableRateGate(stub), priority: "interactive", fetch: countingFetch, timeoutMs: 15_000 });
}

async function newSynthetic(label: string): Promise<string> {
  const r = await (await client()).createSandboxNdr({ reason_code: "CUSTOMER_NOT_REACHABLE", language: "en", customer_name: `Stage3 Synthetic ${label}` });
  expect(r.kind, `sandbox NDR ${label}`).toBe("ok");
  if (r.kind !== "ok") throw new Error("sandbox NDR not created");
  created.add(r.value.awb);
  return r.value.awb;
}

function assertSynthetic(awb: string): void {
  expect(/^(DLVS|NDRS)/.test(awb), "AWB prefix is synthetic").toBe(true);
  expect(created.has(awb), "AWB was created by this run").toBe(true);
}

describe.sequential("Stage 3 live sandbox: evaluator API", () => {
  let convA = "";
  let awbA = "";

  it("unknown AWB is a 404 NDR_NOT_FOUND (first, while the key's budget is fresh)", async () => {
    const r = await app.request("/api/eval/conversations", post({ awb: "DLVS_DOES_NOT_EXIST_STAGE3", tms_api_key: KEY }), e());
    const body = (await r.json()) as { error?: { code?: string } };
    evidence.unknownAwb = { status: r.status, code: body.error?.code ?? null };
    expect(r.status).toBe(404);
    expect(body.error?.code).toBe("NDR_NOT_FOUND");
  });

  it("start on a synthetic NDR: exact contract, one opener, key stored encrypted under the explicit tenant", async () => {
    awbA = await newSynthetic("A");
    const s = await start(awbA);
    expect(s.status).toBe(200);
    expect(s.parsed.success).toBe(true);
    expect(Object.keys(s.raw).sort()).toEqual(["conversation_id", "messages"]);
    convA = s.parsed.data!.conversation_id;
    expect(s.parsed.data!.messages).toHaveLength(1);
    const cred = await env.DB.prepare("SELECT COUNT(*) AS n, MIN(key_ciphertext LIKE 'v1.%') AS enc FROM tms_credentials WHERE tenant_id = ?").bind(EVAL_TENANT).first<{ n: number; enc: number }>();
    expect(cred).toEqual({ n: 1, enc: 1 });
    evidence.start = { status: 200, openerMessages: 1, credentialRows: 1, encrypted: true };
  });

  it("data turn -> one readback, no write; 'Yes, correct' -> verified reattempt, exactly one write; repeat 'yes' writes nothing", async () => {
    const p0 = posts();
    const t1 = await say(convA, "Sorry I missed the call. Please come tomorrow evening.");
    expect(t1).toMatchObject({ status: 200, ok: true });
    expect(t1.texts).toHaveLength(1);
    expect(t1.texts[0]!.trim().endsWith("?")).toBe(true);
    expect(posts()).toBe(p0);
    assertSynthetic(awbA);
    const t2 = await say(convA, "Yes, correct");
    expect(t2.status).toBe(200);
    expect(t2.texts[0]).toMatch(/^Done/);
    expect(posts()).toBe(p0 + 1);
    const ledger = await env.DB.prepare("SELECT action_type, status FROM shipment_actions WHERE tenant_id = ? AND awb = ?").bind(EVAL_TENANT, awbA).all<{ action_type: string; status: string }>();
    expect(ledger.results).toEqual([{ action_type: "reattempt", status: "verified" }]);
    const fresh = await (await client()).getShipment(awbA);
    expect(fresh.kind === "ok" ? fresh.value.status : fresh.kind).toBe("REATTEMPT_SCHEDULED");
    const t3 = await say(convA, "Yes, correct");
    expect(t3.texts).toEqual([]);
    expect(posts()).toBe(p0 + 1);
    evidence.reattempt = { readbackMessages: 1, writesSent: 1, ledger: "verified", freshRead: "REATTEMPT_SCHEDULED", repeatYesWrites: 0 };
  });

  it("credential persistence across turns: every TMS request used the stored key; start again resumes", async () => {
    expect(requests.every((r) => r.keyMatches)).toBe(true);
    const again = await start(awbA);
    expect(again.status).toBe(200);
    expect(again.parsed.data).toEqual({ conversation_id: convA, messages: [] });
    evidence.persistence = { requests: requests.length, allWithStoredKey: true, resumeSameId: true };
  });

  it("closed-case suppression: a closed NDR gets no outreach, no AI call and no write (read-only)", async () => {
    const c = await client();
    const closed = await c.listNdr("closed", 1, 5);
    expect(closed.kind).toBe("ok");
    const candidate = closed.kind === "ok" ? closed.value.data.find((n) => n.awb !== awbA) ?? closed.value.data[0] : undefined;
    expect(candidate, "a closed NDR exists in the sandbox").toBeDefined();
    const p0 = posts();
    const s = await start(candidate!.awb);
    expect(s.status).toBe(200);
    expect(s.parsed.data!.messages).toEqual([]);
    const follow = await say(s.parsed.data!.conversation_id, "Please deliver tomorrow morning");
    expect(follow.texts).toEqual([]);
    expect(posts()).toBe(p0);
    const conv = await env.DB.prepare("SELECT state, eligibility_code FROM conversations WHERE tenant_id = ? AND id = ?").bind(EVAL_TENANT, s.parsed.data!.conversation_id).first();
    expect(conv).toEqual({ state: "ineligible", eligibility_code: "NDR_CLOSED" });
    evidence.closedCase = { messages: 0, followUpMessages: 0, writesSent: 0, state: "ineligible", code: "NDR_CLOSED" };
  });

  it("STOP on a synthetic NDR: one verified opt-out write, then silence", async () => {
    const awb = await newSynthetic("C");
    const s = await start(awb);
    expect(s.parsed.data!.messages).toHaveLength(1);
    assertSynthetic(awb);
    const p0 = posts();
    const stop = await say(s.parsed.data!.conversation_id, "STOP");
    expect(stop.status).toBe(200);
    expect(posts()).toBe(p0 + 1);
    const after = await say(s.parsed.data!.conversation_id, "actually deliver tomorrow");
    expect(after.texts).toEqual([]);
    expect(posts()).toBe(p0 + 1);
    const opt = await env.DB.prepare("SELECT scope, source FROM customer_opt_outs WHERE tenant_id = ?").bind(EVAL_TENANT).all();
    expect(opt.results).toEqual([{ scope: "shipment", source: "stop_command" }]);
    evidence.optOut = { stopMessages: stop.texts.length, writesSent: 1, afterMessages: 0, scope: "shipment" };
  });

  it("budget exhaustion is reported honestly (503 + Retry-After, never a fake result); evidence carries no key", async () => {
    // After this run's traffic the key's 20/min budget may be spent: an interactive request then
    // gets 503 TMS_RATE_LIMITED with Retry-After instead of waiting past the cap or guessing.
    const r = await app.request("/api/eval/conversations", post({ awb: "DLVS_DOES_NOT_EXIST_STAGE3_B", tms_api_key: KEY }), e());
    const body = (await r.json()) as { error?: { code?: string } };
    evidence.lateUnknownAwb = { status: r.status, code: body.error?.code ?? null, retryAfter: r.headers.get("retry-after") !== null };
    expect([404, 503]).toContain(r.status);
    if (r.status === 503) {
      expect(body.error?.code).toBe("TMS_RATE_LIMITED");
      expect(r.headers.get("retry-after")).not.toBeNull();
    }
    const byStatus: Record<string, number> = {};
    for (const q of requests) byStatus[`${q.method} ${q.route} ${q.status}`] = (byStatus[`${q.method} ${q.route} ${q.status}`] ?? 0) + 1;
    evidence.requests = { total: requests.length, posts: posts(), byRouteStatus: byStatus, syntheticAwbsCreated: created.size };
    const out = JSON.stringify(evidence);
    expect(out).not.toContain(KEY);
    console.log(`STAGE3_LIVE_EVIDENCE ${out}`);
  });
});
