/** The second pair of independent reviews of 2026-12-27: consent findings 6-8, recovery findings 1-10. Synthetic data, fake TMS. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { handleMessage, startConversation, type ServiceDeps } from "../../src/worker/conversations/service";
import { ConversationRepository } from "../../src/worker/db/conversation-repo";
import { HAND_OVER_AFTER_MS, isPollingRun } from "../../src/worker/jobs/scheduled";
import type { AppEnv } from "../../src/worker/env";
import { credentialStore } from "../../src/worker/tms/client-factory";
import { consoleRig } from "./support/console-rig";
import { productionRig, stale } from "./support/recovery-rig";

type Rig = Awaited<ReturnType<typeof consoleRig>>;
const MIN = 60_000;
const one = async <T = any>(sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).first<T>())!;
const count = async (sql: string, ...b: unknown[]) => (await one<{ n: number }>(sql, ...b)).n;
const say = (r: Rig, id: string, text: string, over: Partial<ServiceDeps> = {}) => handleMessage(r.e, { ...r.deps, ...over }, r.tenant, id, text);
const outbound = async (r: Rig, id: string) => (await new ConversationRepository(env.DB, env.DATA_ENCRYPTION_KEY!).listMessages(r.tenant, id)).filter((m) => m.direction === "outbound").map((m) => m.text);
const CONFIRMED = /unsubscribed?/i;
const oneConfirmation = { kind: "ok", messages: [expect.stringMatching(CONFIRMED)] };
const optOut = (r: Rig, shipmentId: string) =>
  env.DB.prepare("INSERT INTO customer_opt_outs (id, tenant_id, brand_id, scope, shipment_id, source, created_at) SELECT ?, tenant_id, brand_id, 'shipment', id, 'stop_command', 1 FROM shipments WHERE id = ? AND tenant_id = ?").bind(`oo_${crypto.randomUUID()}`, shipmentId, r.tenant).run();
const hold = (r: Rig, shipmentId: string, until: number) =>
  env.DB.prepare("INSERT INTO contact_preferences (id, tenant_id, brand_id, scope, shipment_id, kind, until_at, set_at) SELECT ?, tenant_id, brand_id, 'shipment', id, 'hold', ?, 1 FROM shipments WHERE id = ? AND tenant_id = ?").bind(`cp_${crypto.randomUUID()}`, until, shipmentId, r.tenant).run();
const busy = (id: string, ms = MIN) => env.DB.prepare("UPDATE conversations SET lease_owner = 'turn_busy', lease_expires_at = ? WHERE id = ?").bind(Date.now() + ms, id).run();
const free = (id: string) => env.DB.prepare("UPDATE conversations SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ?").bind(id).run();
/** D1 on which a batch matching `when` fails. */
const dbFailing = (when: (sqls: string[]) => boolean) => {
  const sqls = new WeakMap<object, string>();
  const wrap = (s: D1PreparedStatement, sql: string): D1PreparedStatement => (sqls.set(s, sql), new Proxy(s, { get: (t, p) => (p === "bind" ? (...a: unknown[]) => { const b = t.bind(...a); sqls.set(b, sql); return b; } : typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p]) }));
  return new Proxy(env.DB, {
    get(t, p) {
      if (p === "prepare") return (sql: string) => wrap(t.prepare(sql), sql);
      if (p === "batch") return async (st: D1PreparedStatement[]) => { if (when(st.map((x) => sqls.get(x) ?? ""))) throw new Error("D1 down"); return t.batch(st); };
      return typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p];
    },
  }) as D1Database;
};

describe("a stored STOP is confirmed with the customer's next message if its own turn could not do it", () => {
  it.each([
    ["in progress", async (_r: Rig, _c: any) => undefined],
    ["taken over", async (r: Rig, c: any) => void (await r.operator.call("POST", `/conversations/${c.id}/takeover`, {}))],
    ["ineligible", async (_r: Rig, c: any) => void (await env.DB.prepare("UPDATE conversations SET state = 'ineligible', eligibility_code = 'NDR_CLOSED' WHERE id = ?").bind(c.id).run())],
    ["finished", async (_r: Rig, c: any) => void (await env.DB.prepare("UPDATE conversations SET state = 'closed_polite', eligibility_code = 'NDR_CLOSED' WHERE id = ?").bind(c.id).run())],
  ])("%s", async (_n, arrange) => {
    const r = await consoleRig();
    const c = await r.opened();
    await arrange(r, c);
    await busy(c.id);
    expect(await say(r, c.id, "STOP", { lockWaitMs: 30 })).toEqual({ kind: "error", status: 409, code: "OPT_OUT_SAVED" });
    await free(c.id);
    expect(await say(r, c.id, "hello?")).toEqual(oneConfirmation);
    expect(await say(r, c.id, "hello??")).toEqual({ kind: "ok", messages: [] });
    expect(await say(r, c.id, "STOP")).toEqual({ kind: "ok", messages: [] });
    expect((await outbound(r, c.id)).filter((t) => CONFIRMED.test(t))).toHaveLength(1);
  });
  it("an operator's opt-out is not confirmed as if the customer had sent it", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await r.operator.call("POST", `/cases/${c.caseId}/actions`, { requestId: crypto.randomUUID(), action: { type: "opt_out" } });
    expect(await say(r, c.id, "hello?")).toEqual({ kind: "ok", messages: [] });
  });
});

describe("the opener", () => {
  const start = (r: Rig, awb: string, over: Partial<AppEnv> = {}) => startConversation({ ...r.e, ...over }, r.deps, { tenantId: r.tenant, tenantKind: "evaluator", apiKey: r.key, awb, channel: "eval" });
  it.each([
    ["an opt-out", (r: Rig, c: any) => optOut(r, c.shipmentId)],
    ["a hold", (r: Rig, c: any) => hold(r, c.shipmentId, r.clock.now() + 60 * MIN)],
  ])("is not handed out again after %s", async (_n, land) => {
    const r = await consoleRig();
    const c = await r.opened();
    expect(await start(r, c.n.awb)).toMatchObject({ resumed: true, messages: [expect.any(String)] });
    await land(r, c);
    expect(await start(r, c.n.awb)).toMatchObject({ resumed: true, messages: [] });
  });
  it.each([
    ["before it is written", 1],
    ["before it is stored", 2],
  ])("an opt-out that lands %s: no message, no reminder, and the case is closed", async (_n, at) => {
    const r = await consoleRig();
    const n = r.api.addNdr(r.ndr({}));
    let seen = 0;
    const land = async () => void (await env.DB.prepare("INSERT INTO customer_opt_outs (id, tenant_id, brand_id, scope, shipment_id, source, created_at) SELECT ?, tenant_id, brand_id, 'shipment', id, 'stop_command', 1 FROM shipments WHERE awb = ? AND tenant_id = ?").bind(`oo_${n.awb}`, n.awb, r.tenant).run());
    const DB = new Proxy(env.DB, {
      get(t, p) {
        // 1: right after the brand configuration was read, so the engine finds it; 2: as the chat is stored.
        if (p === "prepare") return (sql: string) => { const s = t.prepare(sql); if (at !== 1 || seen || !/brand_configs/.test(sql)) return s; seen = 1; return new Proxy(s, { get: (x, q) => (q === "bind" ? (...a: unknown[]) => { const b = x.bind(...a); return { first: async () => (await land(), b.first()), all: async () => (await land(), b.all()) }; } : (x as any)[q]) }); };
        if (p === "batch") return async (st: D1PreparedStatement[]) => { if (at === 2 && !seen && (await env.DB.prepare("SELECT 1 FROM shipments WHERE awb = ? AND tenant_id = ?").bind(n.awb, r.tenant).first())) { seen = 1; await land(); } return t.batch(st); };
        return typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p];
      },
    }) as D1Database;
    const res = await start(r, n.awb, { DB });
    expect(seen).toBe(1);
    expect(res).toMatchObject({ kind: "ok", messages: [] });
    const id = (res as { conversationId: string }).conversationId;
    expect((await one("SELECT state FROM conversations WHERE id = ?", id)).state).toBe("opted_out");
    expect(await one("SELECT k.status, k.outcome FROM ndr_cases k JOIN conversations c ON c.case_id = k.id WHERE c.id = ?", id)).toEqual({ status: "closed", outcome: "opt_out" });
    expect(await count("SELECT COUNT(*) AS n FROM reminder_jobs WHERE conversation_id = ?", id)).toBe(0);
    expect(await outbound(r, id)).toEqual([]);
  });
});

describe("recovery", () => {
  const status = (id: string) => one("SELECT status, last_error_code AS code FROM shipment_actions WHERE id = ?", id);
  const kase = async (id: string) => (await one("SELECT status FROM ndr_cases WHERE id = ?", id)).status;
  const events = async (id: string) => (await env.DB.prepare("SELECT event_type AS e FROM shipment_timeline WHERE json_extract(detail_json, '$.action_id') = ? ORDER BY at, rowid").bind(id).all<{ e: string }>()).results.map((x) => x.e);
  const finish = (id: string, st: string, at: number, code: string | null = null) =>
    env.DB.prepare("UPDATE shipment_actions SET status = ?1, verified_at = CASE WHEN ?1 = 'verified' THEN ?2 END, updated_at = ?2, last_error_code = ?3, lease_until = NULL WHERE id = ?4").bind(st, at, code, id).run();
  async function died() {
    const r = await productionRig();
    await credentialStore(r.e).put(r.tenant, r.key, r.clock.now(), { activate: true });
    const k = await r.added();
    const res = await startConversation(r.e, r.deps, { tenantId: r.tenant, tenantKind: "production", apiKey: r.key, awb: k.awb, channel: "chat" });
    const id = (res as { conversationId: string }).conversationId;
    await env.DB.prepare("UPDATE reminder_jobs SET status = 'cancelled' WHERE conversation_id = ?").bind(id).run(); // its alarm would close the case first
    r.clock.advance(MIN);
    const action = await stale(r.tenant, k, r.clock.now(), 0);
    r.clock.advance(MIN);
    return { r, k, id, action };
  }
  /** POSTs answered by `answer`; everything else by the fake TMS. */
  const posts = (r: Rig, answer: () => Response) => (async (i: RequestInfo | URL, init?: RequestInit) => (init?.method === "POST" ? answer() : r.api.fetch(i, init))) as typeof fetch;

  it.each([
    ["the chat was busy", "CONVERSATION_BUSY", async (r: Rig, id: string) => { await busy(id); const o = await say(r, id, "no, cancel that", { lockWaitMs: 30 }); await free(id); return o; }],
    ["the TMS was down", "TMS_UNAVAILABLE", (r: Rig, id: string) => say(r, id, "no, cancel that", { fetch: (async () => new Response("{}", { status: 500 })) as typeof fetch })],
  ])("the customer wrote again but was refused, because %s: not sent, and a person decides", async (_n, code, write) => {
    const { r, k, id, action } = await died();
    expect(await write(r, id)).toMatchObject({ kind: "error", code });
    r.clock.advance(MIN);
    await r.cron();
    expect(await status(action)).toEqual({ status: "cancelled", code: "CUSTOMER_WROTE_AGAIN" });
    expect(r.api.writes(k.awb)).toEqual([]);
    expect(await kase(k.caseId)).toBe("needs_ops_review");
  });
  it("while a turn of the chat is running it is left alone, and completed by a later run", async () => {
    const { r, id, action } = await died();
    await busy(id);
    await r.cron();
    expect((await status(action)).status).toBe("in_flight");
    await free(id);
    await r.cron();
    expect((await status(action)).status).toBe("verified");
  });
  it("a whole run with a resend and late outcomes stays within 50 D1 queries", async () => {
    const { r, k, action } = await died();
    for (let i = 0; i < 3; i++) await stale(r.tenant, await r.added(), r.clock.now());
    for (let i = 0; i < 2; i++) await finish(await stale(r.tenant, await r.added(), r.clock.now()), "verified", r.clock.now() - 10 * MIN);
    await env.DB.prepare("UPDATE shipment_actions SET lease_until = 1 WHERE id = ?").bind(action).run(); // first in the queue
    let n = 0;
    const real = r.e.DB;
    r.e.DB = new Proxy(env.DB, { get: (t, p) => (p === "prepare" ? (sql: string) => (n++, t.prepare(sql)) : typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p]) }) as D1Database;
    await r.cron();
    r.e.DB = real;
    expect(r.api.writes(k.awb)).toHaveLength(1);
    expect(n).toBeLessThanOrEqual(50);
  });
  it("an outcome that could not be stored is recorded by a later run: an expired date still reaches a person", async () => {
    const { r, k, action } = await died();
    r.clock.set(Date.parse("2026-12-25T00:15:00+05:30")); // a recovery run; 00:10 only polls
    await env.DB.prepare("UPDATE shipment_actions SET created_at = ? WHERE id = ?").bind(r.clock.now() - 20 * MIN, action).run(); // confirmed just before midnight
    const real = r.e.DB;
    r.e.DB = dbFailing((sqls) => sqls.some((q) => q.includes("INSERT INTO shipment_timeline")));
    await r.cron();
    r.e.DB = real;
    expect((await status(action)).status).toBe("cancelled");
    expect(await kase(k.caseId)).not.toBe("needs_ops_review");
    r.clock.advance(6 * MIN);
    await r.cron();
    await r.cron();
    expect(await kase(k.caseId)).toBe("needs_ops_review");
    expect(await events(action)).toEqual(["policy_denied"]);
  });
  it("a rate limit does not drop the booking: it is tried again, and shown as unknown once until then", async () => {
    const { r, k, action } = await died();
    // The gate runs on wall time; each run here is minutes after the pause it was told of.
    const gates = env.TMS_KEY_GATE;
    const nextRun = () => { const n = crypto.randomUUID(); r.e.TMS_KEY_GATE = { idFromName: () => gates.idFromName(n), get: (id: DurableObjectId) => gates.get(id) } as unknown as AppEnv["TMS_KEY_GATE"]; };
    const limited = posts(r, () => new Response(JSON.stringify({ error: { code: "RATE_LIMITED", message: "x" } }), { status: 429, headers: { "retry-after": "300" } }));
    await r.cron(limited);
    expect(await status(action)).toMatchObject({ status: "unknown", code: "RATE_LIMITED" });
    r.clock.advance(6 * MIN);
    nextRun();
    await r.cron(limited);
    expect(await events(action)).toEqual(["action_unknown"]);
    r.clock.advance(6 * MIN);
    nextRun();
    expect(isPollingRun(r.clock.now())).toBe(true);
    await r.cron(); // this run only polls: the row waits for the next one, still open
    expect(await status(action)).toMatchObject({ status: "unknown", code: "RATE_LIMITED" });
    r.clock.advance(5 * MIN);
    nextRun();
    await r.cron();
    // Three attempts are the limit (one was made before the Worker died): then a person has it, never nobody.
    expect(await status(action)).toEqual({ status: "needs_human_review", code: "WRITE_RETRIES_EXHAUSTED" });
    expect(await kase(k.caseId)).toBe("needs_ops_review");
  });
  it("one rate limit, then the booking goes through", async () => {
    const { r, k, action } = await died();
    await r.cron(posts(r, () => new Response("{}", { status: 429, headers: { "retry-after": "300" } })));
    expect((await status(action)).status).toBe("unknown");
    r.clock.advance(6 * MIN);
    const gates = env.TMS_KEY_GATE;
    r.e.TMS_KEY_GATE = { idFromName: () => gates.idFromName("after-the-pause"), get: (id: DurableObjectId) => gates.get(id) } as unknown as AppEnv["TMS_KEY_GATE"];
    await r.cron();
    expect((await status(action)).status).toBe("verified");
    expect(await kase(k.caseId)).toBe("resolved");
    expect(r.api.writes(k.awb)).toHaveLength(1);
  });
  it("a booking the TMS refuses goes to a person", async () => {
    const { r, k, action } = await died();
    await r.cron(posts(r, () => new Response(JSON.stringify({ error: { code: "NOPE", message: "x" } }), { status: 422 })));
    expect((await status(action)).status).toBe("failed");
    expect(await kase(k.caseId)).toBe("needs_ops_review");
  });
  it("late: a row whose payload cannot be read is recorded all the same", async () => {
    const r = await productionRig();
    const k = await r.added();
    const id = await stale(r.tenant, k, r.clock.now());
    await finish(id, "verified", r.clock.now());
    await env.DB.prepare("UPDATE shipment_actions SET payload_ct = 'v1.broken.broken' WHERE id = ?").bind(id).run();
    r.clock.advance(10 * MIN);
    await r.cron();
    expect(await events(id)).toEqual(["action_verified"]);
    expect(await kase(k.caseId)).toBe("resolved");
  });
  it("late: a shipment read since then is not overwritten", async () => {
    const r = await productionRig();
    const k = await r.added();
    const id = await stale(r.tenant, k, r.clock.now());
    await finish(id, "verified", r.clock.now());
    r.clock.advance(MIN);
    await env.DB.prepare("UPDATE shipments SET status = 'OUT_FOR_DELIVERY', last_read_at = ? WHERE id = ?").bind(r.clock.now(), k.shipmentId).run();
    r.clock.advance(10 * MIN);
    await r.cron();
    expect(await events(id)).toEqual(["action_verified"]);
    expect((await one("SELECT status FROM shipments WHERE id = ?", k.shipmentId)).status).toBe("OUT_FOR_DELIVERY");
  });
  it("a row that stays unreadable is shown to a person after an hour, and kept", async () => {
    const r = await productionRig();
    const k = await r.added();
    const id = await stale(r.tenant, k, r.clock.now());
    await env.DB.prepare("UPDATE shipment_actions SET payload_ct = 'v1.broken.broken' WHERE id = ?").bind(id).run();
    await r.cron();
    expect(await kase(k.caseId)).not.toBe("needs_ops_review");
    r.clock.advance(HAND_OVER_AFTER_MS + MIN);
    await r.cron();
    expect(await kase(k.caseId)).toBe("needs_ops_review");
    expect((await status(id)).status).toBe("in_flight");
  });
});

describe("an operator's write", () => {
  const book = (r: Rig, caseId: string, requestId: string = crypto.randomUUID()) => r.operator.call("POST", `/cases/${caseId}/actions`, { requestId, action: { type: "reattempt", date: "2026-12-24", slot: "evening" } });
  it("that may still land is reported as unresolved, also when the request is repeated", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await r.operator.call("POST", `/conversations/${c.id}/takeover`, {});
    r.deps.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST" || !String(i).endsWith("/reattempt")) return r.api.fetch(i, init);
      await optOut(r, c.shipmentId);
      return new Response("{}", { status: 500 });
    }) as typeof fetch;
    const requestId = crypto.randomUUID();
    for (let i = 0; i < 2; i++) expect((await book(r, c.caseId, requestId)).body).toMatchObject({ outcome: "deferred", unresolved: true });
  });
  it("is not sent if the chat went back to the agent in the meantime", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await r.operator.call("POST", `/conversations/${c.id}/takeover`, {});
    r.deps.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== "POST") await env.DB.prepare("UPDATE conversations SET state = 'awaiting_reply', takeover_operator_id = NULL WHERE id = ?").bind(c.id).run();
      return r.api.fetch(i, init);
    }) as typeof fetch;
    expect((await book(r, c.caseId)).body).toMatchObject({ outcome: "blocked", code: "TAKEOVER_REQUIRED" });
    expect(r.api.writes(c.n.awb)).toEqual([]);
  });
});
