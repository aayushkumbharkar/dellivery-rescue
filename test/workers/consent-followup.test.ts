/** Workflows of the two follow-up reviews of 2026-12-27 (docs/reviews/*-followup-*). Synthetic data, fake TMS. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { LlmProvider } from "../../src/ai/provider";
import { ACTION_LEASE_MS } from "../../src/domain/ledger/executor";
import { fireTimer, handleMessage, startConversation, type ServiceDeps } from "../../src/worker/conversations/service";
import { ConversationRepository } from "../../src/worker/db/conversation-repo";
import type { AppEnv } from "../../src/worker/env";
import { isPollingRun } from "../../src/worker/jobs/scheduled";
import { credentialStore } from "../../src/worker/tms/client-factory";
import { consoleRig } from "./support/console-rig";
import { BODY, productionRig, stale } from "./support/recovery-rig";

type Rig = Awaited<ReturnType<typeof consoleRig>>;
const MIN = 60_000;
const FIVE_PM = Date.parse("2026-12-23T17:00:00+05:30");
const CONFIRMED = /unsubscribed?/i; // English and Hinglish
const one = async <T = any>(sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).first<T>())!;
const count = async (sql: string, ...b: unknown[]) => (await one<{ n: number }>(sql, ...b)).n;
const optOuts = (t: string) => count("SELECT COUNT(*) AS n FROM customer_opt_outs WHERE tenant_id = ?", t);
const texts = async (r: Rig, id: string) => (await new ConversationRepository(env.DB, env.DATA_ENCRYPTION_KEY!).listMessages(r.tenant, id)).filter((m) => m.direction === "outbound").map((m) => m.text);
const say = (r: Rig, id: string, text: string, over: Partial<ServiceDeps> = {}) => handleMessage(r.e, { ...r.deps, ...over }, r.tenant, id, text);
const take = (r: Rig, id: string) => r.operator.call("POST", `/conversations/${id}/takeover`, {});
const send = (r: Rig, id: string, text = "Hello") => r.operator.call("POST", `/conversations/${id}/messages`, { requestId: crypto.randomUUID(), text });
const pathOf = (i: RequestInfo | URL) => new URL(String(i)).pathname;
const oneConfirmation = { kind: "ok", messages: [expect.stringMatching(CONFIRMED)] };
const silent = { kind: "ok", messages: [] };
const noAi: LlmProvider = { name: "none", model: "none", propose: () => Promise.reject(new Error("the model must not be called")) };
/** D1, with `before` run ahead of the first batch for which `when` is true. */
const dbWith = (before: () => Promise<unknown>, when: () => Promise<boolean> = async () => true) => {
  let done = false;
  return new Proxy(env.DB, {
    get(t, p) {
      if (p !== "batch") return typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p];
      return async (stmts: D1PreparedStatement[]) => {
        if (!done && (await when())) {
          done = true;
          await before();
        }
        return t.batch(stmts);
      };
    },
  });
};
const hold = (tenant: string, shipmentId: string, now: number, until = FIVE_PM) =>
  env.DB.prepare("INSERT INTO contact_preferences (id, tenant_id, brand_id, scope, shipment_id, kind, until_at, set_at) SELECT ?, tenant_id, brand_id, 'shipment', id, 'hold', ?, ? FROM shipments WHERE tenant_id = ? AND id = ?").bind(`cp_${crypto.randomUUID()}`, until, now, tenant, shipmentId).run();

describe("decision B: STOP in a closed or finished chat", () => {
  // Closed by an RTO: a closed NDR whose shipment still reads as an open NDR is a contradiction for Ops, not a closed case.
  const closeNdr = (r: Rig, awb: string) => void ((r.api.ndrs.get(awb)!.status = "closed"), (r.api.tms.shipments.get(awb)!.status = "RTO_CONFIRMED"));
  const setState = (id: string, state: string, code: string | null = null) => env.DB.prepare("UPDATE conversations SET state = ?, eligibility_code = ? WHERE id = ?").bind(state, code, id).run();
  it.each([
    ["booked and verified", "verified_closed", async (r: Rig, c: any) => void (await say(r, c.id, "tomorrow evening please"), await say(r, c.id, "yes"))],
    ["closed politely", "closed_polite", async (_r: Rig, c: any) => void (await setState(c.id, "closed_polite"))],
    ["found closed earlier", "ineligible", async (r: Rig, c: any) => void (closeNdr(r, c.n.awb), await say(r, c.id, "where is it?"))],
    ["found closed by this very message", "ineligible", async (r: Rig, c: any) => closeNdr(r, c.n.awb)],
    ["finished, and the NDR closed since", "closed_polite", async (_r: Rig, c: any) => void (await setState(c.id, "closed_polite", "NDR_CLOSED"))],
  ])("%s: one confirmation; not reopened; no AI, no TMS write, no reminder", async (_n, state, arrange) => {
    const r = await consoleRig();
    const c = await r.opened();
    await arrange(r, c);
    const before = r.api.writes().length;
    const over = (await r.conv(c.id))!.state === state;
    const asked = r.api.requests.length;
    const kase = await one("SELECT status, outcome FROM ndr_cases WHERE id = ?", c.caseId);
    expect(await say(r, c.id, "STOP", { provider: noAi })).toEqual(oneConfirmation);
    expect(await say(r, c.id, "STOP", { provider: noAi })).toEqual(silent);
    expect(await say(r, c.id, "please stop", { provider: noAi })).toEqual(silent);
    expect((await r.conv(c.id))!.state).toBe(state);
    expect(r.api.writes().length).toBe(before);
    if (over) expect(r.api.requests.length).toBe(asked); // not even a read
    expect(await count("SELECT COUNT(*) AS n FROM reminder_jobs WHERE conversation_id = ? AND status = 'scheduled'", c.id)).toBe(0);
    expect((await texts(r, c.id)).filter((t) => CONFIRMED.test(t))).toHaveLength(1);
    if (state !== "ineligible") expect(await one("SELECT status, outcome FROM ndr_cases WHERE id = ?", c.caseId)).toEqual(kase);
    expect(await optOuts(r.tenant)).toBe(1);
  });
  it("delivered twice at the same moment: still one", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await setState(c.id, "closed_polite");
    const out = await Promise.all([say(r, c.id, "STOP"), say(r, c.id, "STOP"), say(r, c.id, "deliver tomorrow stop")]);
    expect(out.flatMap((o) => (o.kind === "ok" ? o.messages : ["error"]))).toHaveLength(1);
    expect((await texts(r, c.id)).filter((t) => CONFIRMED.test(t))).toHaveLength(1);
  });
  it("not stored: not confirmed", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await setState(c.id, "closed_polite");
    const DB = new Proxy(env.DB, { get: (t, p) => (p === "prepare" ? (sql: string) => { if (/INSERT[^(]*customer_opt_outs/i.test(sql)) throw new Error("D1 down"); return t.prepare(sql); } : typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p]) });
    expect(await handleMessage({ ...r.e, DB } as AppEnv, r.deps, r.tenant, c.id, "STOP")).toMatchObject({ kind: "error", code: "OPT_OUT_NOT_RECORDED" });
    expect(await texts(r, c.id)).toHaveLength(1);
  });
});

describe("whole conversations with the reported phrases", () => {
  it.each(["Near S.T. stop", "Shivaji Chowk STOP", "गांधी चौक बस STOP", "The driver never came, no calls, no messages", "Please don't stop messaging me", "Your drivers do not message me"])("%j: no opt-out, no preference, the chat goes on", async (text) => {
    const r = await consoleRig();
    const c = await r.opened();
    expect((await say(r, c.id, text)).kind).toBe("ok");
    expect([await optOuts(r.tenant), await count("SELECT COUNT(*) AS n FROM contact_preferences WHERE tenant_id = ?", r.tenant)]).toEqual([0, 0]);
    expect((await r.conv(c.id))!.state).not.toBe("opted_out");
  });
  it.each(["Deliver tomorrow stop", "Come after 5 PM STOP", "Wrong address STOP", "message nahi chahiye"])("%j: opted out, nothing booked", async (text) => {
    const r = await consoleRig();
    const c = await r.opened();
    expect(await say(r, c.id, text)).toEqual(oneConfirmation);
    expect(await say(r, c.id, "yes")).toEqual(silent);
    expect(r.api.writes().map((w) => w.actionType)).toEqual(["opt_out"]);
  });
  it("a landmark with 'stop' in it reaches the TMS as the customer wrote it", async () => {
    const r = await consoleRig();
    const c = await r.opened({ reason_code: "ADDRESS_ISSUE" });
    r.api.tms.allServiceable = true;
    // Five turns at once need more than one key's budget per minute, and waiting for a slot does not wait in tests.
    const gates = env.TMS_KEY_GATE;
    r.e.TMS_KEY_GATE = { idFromName: () => gates.idFromName(crypto.randomUUID()), get: (id: DurableObjectId) => gates.get(id) } as unknown as AppEnv["TMS_KEY_GATE"];
    for (const t of ["my address is wrong", "Flat 12, Rose Apartments, MG Road", "Near S.T. stop", "400013", "yes"]) await say(r, c.id, t);
    expect(await optOuts(r.tenant)).toBe(0);
    const w = r.api.writes().filter((x) => x.actionType === "address_update");
    expect(w).toHaveLength(1);
    expect(r.api.tms.shipments.get(c.n.awb)!.address.landmark).toBe("Near S.T. stop");
  });
});

describe("a hold", () => {
  it("is not ended by an ordinary message, only by an explicit change or its time", async () => {
    const r = await consoleRig();
    const [a, b] = [await r.opened(), await r.opened()];
    for (const c of [a, b]) {
      await take(r, c.id);
      await say(r, c.id, "Don't message me until 5 pm");
      r.clock.advance(MIN);
      await say(r, c.id, "ok thanks");
      expect((await send(r, c.id)).body.error.code).toBe("CONTACT_HOLD");
    }
    await say(r, a.id, "you can message me now");
    expect((await send(r, a.id)).status).toBe(200);
    expect((await send(r, b.id)).body.error.code).toBe("CONTACT_HOLD");
    r.clock.set(FIVE_PM);
    expect((await send(r, b.id)).status).toBe(200);
  });
  it("a new wish replaces it, and lifting calls does not lift messages", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await take(r, c.id);
    await say(r, c.id, "Don't message me until 5 pm");
    await say(r, c.id, "don't call me");
    await say(r, c.id, "you can call me now");
    expect((await r.operator.call("GET", `/cases/${c.caseId}`)).body.shipment.contact).toEqual({ noCalls: false, noCallsUntil: null, held: true, holdUntil: FIVE_PM, noChannels: [], frequency: null });
    r.clock.advance(MIN);
    await say(r, c.id, "Don't message me until 12 pm");
    expect((await r.operator.call("GET", `/cases/${c.caseId}`)).body.shipment.contact.holdUntil).toBe(Date.parse("2026-12-23T12:00:00+05:30"));
  });
  it("nothing lifts an opt-out", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await say(r, c.id, "STOP");
    expect(await say(r, c.id, "you can message me now")).toEqual(silent);
    expect(await optOuts(r.tenant)).toBe(1);
  });
  it("landing while the opener is being sent: no opener, nothing stored, and the chat can be started later", async () => {
    const r = await productionRig();
    await credentialStore(r.e).put(r.tenant, r.key, r.clock.now(), { activate: true });
    const k = await r.added();
    const DB = dbWith(() => hold(r.tenant, k.shipmentId, r.clock.now()), async () => (await count("SELECT COUNT(*) AS n FROM ndr_cases WHERE id = ? AND eligibility_checked_at IS NULL", k.caseId)) === 1 && armed);
    let armed = false;
    const fetchHook = (async (i: RequestInfo | URL, init?: RequestInit) => {
      if (pathOf(i).startsWith("/v1/shipments/")) armed = true;
      return r.api.fetch(i, init);
    }) as typeof fetch;
    // The shipment read is followed by its own sync, so the first batch after it is the opener's.
    const input = { tenantId: r.tenant, tenantKind: "production", apiKey: r.key, awb: k.awb, channel: "chat" } as const;
    expect(await startConversation({ ...r.e, DB } as AppEnv, { ...r.deps, fetch: fetchHook }, input)).toMatchObject({ kind: "error", status: 409, code: "CONTACT_HOLD" });
    expect(await count("SELECT COUNT(*) AS n FROM contact_preferences WHERE tenant_id = ?", r.tenant)).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM conversations WHERE case_id = ?", k.caseId)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ?", r.tenant)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM shipment_timeline WHERE case_id = ? AND event_type = 'conversation_started'", k.caseId)).toBe(0);
    r.clock.set(FIVE_PM);
    expect(await startConversation(r.e, r.deps, input)).toMatchObject({ kind: "ok", messages: [expect.any(String)] });
  });
});

describe("consent is decided in the transaction that sends", () => {
  const due = WED() + 180 * MIN;
  function WED() {
    return Date.parse("2026-12-23T10:00:00+05:30");
  }
  it("a STOP that lands just before the reminder is stored: no reminder, now or on the retry", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    r.clock.set(due);
    let stop: ReturnType<typeof say> | null = null;
    const beforeCommit = async () => {
      if (stop) return;
      stop = say(r, c.id, "STOP");
      for (let i = 0; i < 100 && (await optOuts(r.tenant)) === 0; i++) await new Promise((d) => setTimeout(d, 10));
    };
    expect((await fireTimer(r.e, { ...r.deps, beforeCommit }, r.tenant, c.id)).kind).toBe("busy");
    expect(await stop!).toEqual(oneConfirmation);
    await fireTimer(r.e, r.deps, r.tenant, c.id);
    expect(await texts(r, c.id)).toHaveLength(2); // opener, confirmation
  });
  it("a hold that lands just before the reminder is stored moves it", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    r.clock.set(due);
    expect((await fireTimer(r.e, { ...r.deps, beforeCommit: async () => void (await hold(r.tenant, c.shipmentId, due)) }, r.tenant, c.id)).kind).toBe("busy");
    expect(await fireTimer(r.e, r.deps, r.tenant, c.id)).toEqual({ kind: "wait", dueAt: FIVE_PM, timerKind: "reminder" });
    expect(await texts(r, c.id)).toHaveLength(1);
  });
  it.each([
    ["STOP", "OPTED_OUT", (r: Rig, c: any) => env.DB.prepare("INSERT INTO customer_opt_outs (id, tenant_id, brand_id, scope, shipment_id, source, created_at) SELECT ?, tenant_id, brand_id, 'shipment', id, 'stop_command', 1 FROM shipments WHERE id = ? AND tenant_id = ?").bind(`oo_${c.id}`, c.shipmentId, r.tenant).run()],
    ["a hold", "CONTACT_HOLD", (r: Rig, c: any) => hold(r.tenant, c.shipmentId, r.clock.now())],
  ])("%s that lands just before an operator's message is stored refuses it", async (_n, code, land) => {
    const r = await consoleRig();
    const c = await r.opened();
    await take(r, c.id);
    const real = r.e.DB;
    r.e.DB = dbWith(() => land(r, c)) as D1Database;
    const res = await send(r, c.id);
    r.e.DB = real;
    expect(res.body.error.code).toBe(code);
    expect(await texts(r, c.id)).toHaveLength(1);
  });
});

describe("recovery", () => {
  const status = (id: string) => one("SELECT status, last_error_code AS code FROM shipment_actions WHERE id = ?", id);
  /** An agent's booking whose Worker died, in a chat that can still move. */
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
    return { r, k, id, action, later: () => r.clock.advance(MIN) };
  }
  it("a chat that has not moved: the confirmed booking is completed", async () => {
    const { r, k, action, later } = await died();
    later();
    await r.cron();
    expect(await status(action)).toMatchObject({ status: "verified" });
    expect(r.api.writes(k.awb).map((w) => w.actionType)).toEqual(["reattempt"]);
  });
  it.each([
    ["the customer said no", (x: Awaited<ReturnType<typeof died>>) => say(x.r, x.id, "no")],
    ["an operator took over", (x: Awaited<ReturnType<typeof died>>) => take(x.r, x.id)],
  ])("%s since: it is not sent", async (_n, move) => {
    const x = await died();
    await move(x);
    x.later();
    await x.r.cron();
    expect(await status(x.action)).toEqual({ status: "cancelled", code: "CONVERSATION_MOVED_ON" });
    expect(x.r.api.writes(x.k.awb)).toEqual([]);
  });
  it("a date that has passed: not sent, and the case goes to a person", async () => {
    const { r, k, action } = await died();
    // Every third run only polls (50 D1 queries a run): nothing is sent there, and the next run settles the row.
    r.clock.set(Date.parse("2026-12-25T00:10:00+05:30"));
    expect(isPollingRun(r.clock.now())).toBe(true);
    await r.cron();
    expect(r.api.writes(k.awb)).toEqual([]);
    r.clock.advance(5 * MIN);
    await r.cron();
    expect(await status(action)).toEqual({ status: "cancelled", code: "DATE_IN_PAST" });
    expect(r.api.writes(k.awb)).toEqual([]);
    expect((await one("SELECT status FROM ndr_cases WHERE id = ?", k.caseId)).status).toBe("needs_ops_review");
  });
  it("rows that cannot be read do not stop the ones behind them", async () => {
    const r = await productionRig();
    const bad = [];
    for (let i = 0; i < 4; i++) bad.push(await stale(r.tenant, await r.added(), r.clock.now(), 10 * MIN));
    for (const id of bad) await env.DB.prepare("UPDATE shipment_actions SET payload_ct = 'v1.broken.broken' WHERE id = ?").bind(id).run();
    const k = await r.added();
    await r.api.tms.write("reattempt", k.awb, BODY, "landed");
    const good = await stale(r.tenant, k, r.clock.now());
    for (let i = 0; i < 5; i++) await r.cron(); // one row a run
    expect(await status(good)).toMatchObject({ status: "verified" });
    for (const id of bad) expect((await status(id)).status).toBe("in_flight"); // kept, for when the key is back
  });
  it("a result that never reached the case is recorded later, once", async () => {
    const r = await productionRig();
    const k = await r.added();
    const id = await stale(r.tenant, k, r.clock.now());
    await env.DB.prepare("UPDATE shipment_actions SET status = 'verified', verified_at = ?1, updated_at = ?1, lease_until = NULL WHERE id = ?2").bind(r.clock.now(), id).run();
    r.clock.advance(10 * MIN);
    await r.cron();
    await r.cron();
    expect(await count("SELECT COUNT(*) AS n FROM shipment_timeline WHERE case_id = ? AND event_type = 'action_verified'", k.caseId)).toBe(1);
    expect(await one("SELECT status, outcome FROM ndr_cases WHERE id = ?", k.caseId)).toEqual({ status: "resolved", outcome: "reattempt_scheduled" });
  });
  it("the final eligibility check cannot answer after an unverified write: the write is still on the timeline", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await say(r, c.id, "please come tomorrow evening");
    let posted = false;
    const fetchHook = (async (i: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        posted = true;
        return new Response(JSON.stringify({ error: { code: "NOPE", message: "x" } }), { status: 422 });
      }
      return posted ? new Response("{}", { status: 500 }) : r.api.fetch(i, init);
    }) as typeof fetch;
    expect(await say(r, c.id, "yes", { fetch: fetchHook })).toMatchObject({ kind: "error" });
    expect(await count("SELECT COUNT(*) AS n FROM shipment_timeline WHERE shipment_id = ? AND event_type = 'action_failed'", c.shipmentId)).toBe(1);
  });
  it("an operator's booking overtaken by STOP while unresolved is shown as unknown, not as refused", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await take(r, c.id);
    r.deps.fetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && pathOf(i).endsWith("/reattempt")) {
        await env.DB.prepare("INSERT INTO customer_opt_outs (id, tenant_id, brand_id, scope, shipment_id, source, created_at) SELECT ?, tenant_id, brand_id, 'shipment', id, 'stop_command', 1 FROM shipments WHERE id = ?").bind(`oo_${c.id}`, c.shipmentId).run();
        return new Response("{}", { status: 500 });
      }
      return r.api.fetch(i, init);
    }) as typeof fetch;
    await r.operator.call("POST", `/cases/${c.caseId}/actions`, { requestId: crypto.randomUUID(), action: { type: "reattempt", date: "2026-12-24", slot: "evening" } });
    expect((await one("SELECT status FROM shipment_actions WHERE shipment_id = ? AND action_type = 'reattempt'", c.shipmentId)).status).toBe("unknown");
    expect(await count("SELECT COUNT(*) AS n FROM shipment_timeline WHERE shipment_id = ? AND event_type = 'action_unknown'", c.shipmentId)).toBe(1);
  });
  it("uses the lease: nothing happens before it ends", async () => {
    const r = await productionRig();
    const id = await stale(r.tenant, await r.added(), r.clock.now(), -ACTION_LEASE_MS);
    await r.cron();
    expect((await status(id)).status).toBe("in_flight");
  });
});
