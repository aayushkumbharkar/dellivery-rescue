/** Owner policies of 2026-12-27: opt-out overrides recovery; call-only and time-bound wishes are not an opt-out. Synthetic data, fake TMS. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ACTION_LEASE_MS } from "../../src/domain/ledger/executor";
import { fireTimer, handleMessage } from "../../src/worker/conversations/service";
import { D1ActionLedger } from "../../src/worker/db/d1-action-ledger";
import { credentialStore } from "../../src/worker/tms/client-factory";
import { WED_10_IST } from "./support/eval-rig";
import { consoleRig } from "./support/console-rig";
import { productionRig, stale } from "./support/recovery-rig";

type Rig = Awaited<ReturnType<typeof consoleRig>>;
type Case = Awaited<ReturnType<Rig["opened"]>>;
const MIN = 60_000;
const FIVE_PM = Date.parse("2026-12-23T17:00:00+05:30");
const PHONE = "+919812300045";
const same = { brand: "FakeStyle", customer: { name: "Synthetic Person", phone: PHONE, preferred_language: "en" as const } };
const one = async <T>(sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).first<T>())!;
const optOuts = async (tenant: string) => (await one<{ n: number }>("SELECT COUNT(*) AS n FROM customer_opt_outs WHERE tenant_id = ?", tenant)).n;
const send = (r: Rig, id: string, text = "Hello, this is the team") => r.operator.call("POST", `/conversations/${id}/messages`, { requestId: crypto.randomUUID(), text });
const outbound = async (r: Rig, id: string) => (await r.messages(id)).filter((m) => m.direction === "outbound").length;
const posts = (r: Rig, op: string) => r.api.requests.filter((q) => q.method === "POST" && q.path.endsWith(op)).length;

/** Customer says "yes" to a booking, and really sends STOP while the TMS is handling request `at`. */
async function stopDuring(r: Rig, c: Case, at: (method: string, path: string, n: number) => boolean) {
  await r.say(c.id, "please come tomorrow evening");
  let stop: ReturnType<typeof handleMessage> | null = null;
  let n = 0;
  const hook = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const path = new URL(String(input)).pathname;
    if (!stop && at(method, path, method === "GET" && path.startsWith("/v1/shipments/") ? ++n : n)) {
      stop = handleMessage(r.e, r.deps, r.tenant, c.id, "STOP"); // waits for the running turn, but is recorded at once
      for (let i = 0; i < 100 && (await optOuts(r.tenant)) === 0; i++) await new Promise((d) => setTimeout(d, 10));
    }
    return r.api.fetch(input, init);
  }) as typeof fetch;
  const yes = await handleMessage(r.e, { ...r.deps, fetch: hook }, r.tenant, c.id, "yes");
  return { yes, stop: await stop! };
}
const isBooking = (method: string, path: string) => method === "POST" && path.endsWith("/reattempt");

describe("policy 1: an opt-out overrides recovery", () => {
  it("STOP before the booking is sent: no booking, no reply about it, one TMS opt-out", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const { yes, stop } = await stopDuring(r, c, (m, p, n) => m === "GET" && p.startsWith("/v1/shipments/") && n === 2);
    expect(r.api.writes(c.n.awb).map((w) => w.actionType)).toEqual(["opt_out"]);
    expect([yes, stop.kind]).toEqual([{ kind: "ok", messages: [] }, "ok"]);
    expect((await r.conv(c.id))!.state).toBe("opted_out");
  });

  it("STOP during an ambiguous booking that landed: recorded as booked, not announced, not repeated", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    r.api.tms.injectWriteFault("timeout_after_apply");
    const { yes } = await stopDuring(r, c, isBooking);
    expect(yes).toEqual({ kind: "ok", messages: [] });
    expect(posts(r, "/reattempt")).toBe(1);
    expect((await one<{ status: string }>("SELECT status FROM shipment_actions WHERE shipment_id = ? AND action_type = 'reattempt'", c.shipmentId)).status).toBe("verified");
    expect((await one<{ status: string }>("SELECT status FROM shipments WHERE id = ?", c.shipmentId)).status).toBe("REATTEMPT_SCHEDULED");
    expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM shipment_timeline WHERE conversation_id = ? AND event_type = 'action_verified'", c.id)).n).toBeGreaterThan(0);
    expect((await r.conv(c.id))!.state).toBe("opted_out");
  });

  it("STOP during an ambiguous booking that is not visible: never re-sent, left for recovery", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    r.api.tms.injectWriteFault("timeout_before_apply");
    await stopDuring(r, c, isBooking);
    expect(posts(r, "/reattempt")).toBe(1);
    expect(await one("SELECT status, last_error_code AS code FROM shipment_actions WHERE shipment_id = ? AND action_type = 'reattempt'", c.shipmentId)).toEqual({ status: "unknown", code: "OPTED_OUT" });
  });

  it.each(["queued", "leased"])("recovery job %s when the opt-out lands: nothing is booked", async (when) => {
    const r = await productionRig();
    const k = await r.added(same);
    const id = await stale(r.tenant, k, r.clock.now());
    const contact = await one<{ h: string; b: string }>("SELECT ci.identifier_hmac AS h, s.brand_id AS b FROM shipments s JOIN customer_identifiers ci ON ci.customer_id = s.customer_id WHERE s.id = ?", k.shipmentId);
    const optOut = () => env.DB.prepare("INSERT OR IGNORE INTO customer_opt_outs (id, tenant_id, brand_id, scope, contact_hmac, source, created_at) VALUES (?, ?, ?, 'contact', ?, 'stop_command', 1)").bind(`oo_${id}`, r.tenant, contact.b, contact.h).run();
    if (when === "queued") await optOut();
    await r.cron((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname.endsWith(`/shipments/${k.awb}`)) await optOut(); // the job holds its lease and is reading
      return r.api.fetch(input, init);
    }) as typeof fetch);
    expect(r.api.writes(k.awb)).toEqual([]);
    expect(await one("SELECT status, last_error_code AS code FROM shipment_actions WHERE id = ?", id)).toEqual({ status: "cancelled", code: "OPTED_OUT" });
    expect((await one<{ status: string }>("SELECT status FROM ndr_cases WHERE id = ?", k.caseId)).status).not.toBe("resolved");
  });

  it("a booking left ambiguous by an opt-out is settled by a later read, never by a second booking", async () => {
    const r = await productionRig();
    const k = await r.added();
    const id = await stale(r.tenant, k, r.clock.now(), ACTION_LEASE_MS);
    await env.DB.prepare("UPDATE shipments SET opted_out = 1 WHERE id = ?").bind(k.shipmentId).run();
    await r.api.tms.write("reattempt", k.awb, { date: "2026-12-24", slot: "evening", note: "x" }, "late");
    await r.cron();
    expect((await one<{ status: string }>("SELECT status FROM shipment_actions WHERE id = ?", id)).status).toBe("verified");
    expect(posts(r, "/reattempt")).toBe(0);
  });

  it.each(["STOP", "unsubscribe", "मुझे मैसेज मत भेजो"])("%s is kept when the TMS is down, and nothing is sent afterwards", async (text) => {
    const r = await consoleRig();
    const c = await r.opened();
    r.api.lookupFailures = 1_000;
    expect(await handleMessage(r.e, r.deps, r.tenant, c.id, text)).toEqual({ kind: "ok", messages: [expect.any(String)] });
    expect(await optOuts(r.tenant)).toBe(1);
    expect((await r.conv(c.id))!.state).toBe("opted_out");
    r.api.lookupFailures = 0;
    r.clock.advance(300 * MIN);
    await fireTimer(r.e, r.deps, r.tenant, c.id);
    expect(await outbound(r, c.id)).toBe(2); // the opener and the one confirmation
  });

  it("an opt-out with no usable credential is still kept", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await env.DB.prepare("UPDATE tms_credentials SET revoked_at = 1 WHERE tenant_id = ?").bind(r.tenant).run();
    await r.say(c.id, "STOP");
    expect([await optOuts(r.tenant), (await r.conv(c.id))!.state]).toEqual([1, "opted_out"]);
  });

  it("STOP still gets its one confirmation, and natural language after an escalation is honoured", async () => {
    const r = await consoleRig();
    const [a, b] = [await r.opened(), await r.opened()];
    expect((await r.say(a.id, "STOP")).body.messages.map((m) => m.text)).toEqual([expect.stringMatching(/unsubscribed/i)]);
    await env.DB.prepare("UPDATE conversations SET state = 'escalated' WHERE id = ?").bind(b.id).run();
    expect((await r.say(b.id, "unsubscribe")).body.messages.map((m) => m.text)).toEqual([expect.stringMatching(/unsubscribed/i)]);
    expect(await optOuts(r.tenant)).toBe(2);
  });

  it("scope: evaluator shipments stay isolated, a production contact is covered on every shipment of the brand", async () => {
    const e = await consoleRig();
    const [x, y] = [await e.opened(same), await e.opened(same)];
    await e.say(x.id, "STOP");
    const ledger = new D1ActionLedger(env.DB, env.DATA_ENCRYPTION_KEY!);
    expect([await ledger.optedOut(e.tenant, x.shipmentId), await ledger.optedOut(e.tenant, y.shipmentId)]).toEqual([true, false]);
    await e.say(y.id, "please come tomorrow evening");
    await e.say(y.id, "yes");
    expect(e.api.writes(y.n.awb).map((w) => w.actionType)).toEqual(["reattempt"]);

    const p = await productionRig();
    const [k, sibling, stranger] = [await p.added(same), await p.added(same), await p.added({ brand: "FakeStyle" })];
    const row = await one<{ h: string; b: string }>("SELECT ci.identifier_hmac AS h, s.brand_id AS b FROM shipments s JOIN customer_identifiers ci ON ci.customer_id = s.customer_id WHERE s.id = ?", k.shipmentId);
    await env.DB.prepare("INSERT INTO customer_opt_outs (id, tenant_id, brand_id, scope, contact_hmac, source, created_at) VALUES (?, ?, ?, 'contact', ?, 'stop_command', 1)").bind(crypto.randomUUID(), p.tenant, row.b, row.h).run();
    expect(await Promise.all([k, sibling, stranger].map((s) => ledger.optedOut(p.tenant, s.shipmentId)))).toEqual([true, true, false]);
    expect(await ledger.optedOut(e.tenant, sibling.shipmentId)).toBe(false); // another tenant's id
  });
});

describe("policy 2: preferences that are not an opt-out", () => {
  it("'Don't call me before 5 pm' keeps the chat going to a verified booking", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const first = await r.say(c.id, "Don't call me before 5 pm");
    expect(first.body.messages.map((m) => m.text)).toEqual([expect.stringMatching(/won't call you from this chat before .*5:00 PM/i)]);
    expect((await r.conv(c.id))!.state).toBe("awaiting_reply");
    const both = await r.say(c.id, "Don't call me before 5 pm, come tomorrow evening");
    expect(both.body.messages).toHaveLength(2);
    expect(both.body.messages[1]!.text).toMatch(/evening.*correct\?$/i);
    // A yes beside another wish is not a bare confirmation.
    await r.say(c.id, "yes, and don't call me");
    expect(r.api.writes(c.n.awb)).toEqual([]);
    await r.say(c.id, "yes");
    expect(r.api.writes(c.n.awb).map((w) => w.actionType)).toEqual(["reattempt"]);
    expect(await optOuts(r.tenant)).toBe(0);
    const view = await r.operator.call("GET", `/cases/${c.caseId}`);
    expect(view.body.shipment).toMatchObject({ optedOut: false, contact: { noCalls: true, holdUntil: null } });
  });

  it("the same wish during a takeover does not opt the customer out, and the operator can go on", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await r.operator.call("POST", `/conversations/${c.id}/takeover`, {});
    await r.say(c.id, "Don't call me before 5 pm");
    expect((await send(r, c.id)).status).toBe(200);
    expect([await optOuts(r.tenant), r.api.writes(c.n.awb)]).toEqual([0, []]);
  });

  it("'Don't message me until 5 pm' during a takeover holds operator messages until then, or until the customer says otherwise", async () => {
    const r = await consoleRig();
    const [a, b] = [await r.opened(), await r.opened()];
    for (const c of [a, b]) {
      await r.operator.call("POST", `/conversations/${c.id}/takeover`, {});
      await r.say(c.id, "Don't message me until 5 pm");
      expect((await send(r, c.id)).body.error.code).toBe("CONTACT_HOLD");
    }
    r.clock.advance(MIN);
    await r.say(a.id, "actually, are you there?");
    expect((await send(r, a.id)).body.error.code).toBe("CONTACT_HOLD");
    await r.say(a.id, "you can message me now");
    expect((await send(r, a.id)).status).toBe(200);
    expect((await send(r, b.id)).body.error.code).toBe("CONTACT_HOLD");
    r.clock.set(FIVE_PM);
    expect((await send(r, b.id)).status).toBe(200);
    expect(await optOuts(r.tenant)).toBe(0);
  });

  it("a hold moves the contact's reminders and openers to its end; it is not an opt-out", async () => {
    const r = await productionRig();
    await credentialStore(r.e).put(r.tenant, r.key, r.clock.now(), { activate: true });
    const [a, b, c] = [await r.added(same), await r.added(same), await r.added(same)];
    const chat = (k: { caseId: string }) => r.operator.call("POST", `/cases/${k.caseId}/chat`, {});
    const [ca, cb] = [(await chat(a)).body.conversationId as string, (await chat(b)).body.conversationId as string];
    r.clock.advance(MIN);
    const said = await handleMessage(r.e, r.deps, r.tenant, ca, "Don't message me until 5 pm");
    expect(said).toEqual({ kind: "ok", messages: [expect.stringMatching(/5:00 PM/)] });

    const refused = await chat(c);
    expect([refused.status, refused.body.error.code]).toEqual([409, "CONTACT_HOLD"]);
    r.clock.set(WED_10_IST + 180 * MIN); // the reminder of the other chat is due
    expect(await fireTimer(r.e, r.deps, r.tenant, cb)).toEqual({ kind: "wait", dueAt: FIVE_PM, timerKind: "reminder" });
    expect(await outbound(r, cb)).toBe(1);
    expect(await one("SELECT status, due_at FROM reminder_jobs WHERE conversation_id = ? AND kind = 'reminder'", cb)).toEqual({ status: "scheduled", due_at: FIVE_PM });

    r.clock.set(FIVE_PM);
    await fireTimer(r.e, r.deps, r.tenant, cb);
    expect(await outbound(r, cb)).toBe(2);
    expect((await chat(c)).status).toBe(200);
    expect(await optOuts(r.tenant)).toBe(0);
  });

  it("a hold is kept when the TMS is down", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    r.api.lookupFailures = 1_000;
    await handleMessage(r.e, r.deps, r.tenant, c.id, "Don't message me until 5 pm");
    expect(await one("SELECT kind, scope, until_at FROM contact_preferences WHERE tenant_id = ?", r.tenant)).toEqual({ kind: "hold", scope: "shipment", until_at: FIVE_PM });
  });
});
