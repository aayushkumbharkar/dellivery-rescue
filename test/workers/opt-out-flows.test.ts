/** Whole conversation, console and cron flows around an opt-out (owner decisions of 2026-12-27). Synthetic data, fake TMS. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ACTION_LEASE_MS } from "../../src/domain/ledger/executor";
import { handleMessage, startConversation, type ServiceDeps } from "../../src/worker/conversations/service";
import { ConversationRepository } from "../../src/worker/db/conversation-repo";
import { runScheduled } from "../../src/worker/jobs/scheduled";
import { credentialStore } from "../../src/worker/tms/client-factory";
import type { AppEnv } from "../../src/worker/env";
import { consoleRig } from "./support/console-rig";
import { productionRig, stale } from "./support/recovery-rig";

type Rig = Awaited<ReturnType<typeof consoleRig>>;
type Case = { id: string; caseId: string; shipmentId: string };
const CONFIRMED = /unsubscribed/i;
const one = async <T = any>(sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).first<T>())!;
const count = async (sql: string, ...b: unknown[]) => (await one<{ n: number }>(sql, ...b)).n;
const optOuts = (tenant: string) => count("SELECT COUNT(*) AS n FROM customer_opt_outs WHERE tenant_id = ?", tenant);
const events = (id: string, type: string) => count("SELECT COUNT(*) AS n FROM shipment_timeline WHERE conversation_id = ? AND event_type = ?", id, type);
const texts = async (r: Rig, id: string) => (await new ConversationRepository(env.DB, env.DATA_ENCRYPTION_KEY!).listMessages(r.tenant, id)).filter((m) => m.direction === "outbound").map((m) => m.text);
const confirmations = async (r: Rig, id: string) => (await texts(r, id)).filter((t) => CONFIRMED.test(t)).length;
const say = (r: Rig, id: string, text: string, over: Partial<ServiceDeps> = {}) => handleMessage(r.e, { ...r.deps, ...over }, r.tenant, id, text);
const act = (r: Rig, caseId: string, action: unknown, requestId = crypto.randomUUID()) => r.operator.call("POST", `/cases/${caseId}/actions`, { requestId, action });
const take = (r: Rig, id: string) => r.operator.call("POST", `/conversations/${id}/takeover`, {});
const pathOf = (i: RequestInfo | URL) => new URL(String(i)).pathname;
const oneConfirmation = { kind: "ok", messages: [expect.stringMatching(CONFIRMED)] };

/** Sends STOP for real the first time `at` matches, once the opt-out is stored lets the request go on. */
function stopWhen(r: Rig, id: string, at: (method: string, path: string) => boolean) {
  const s: { stop: ReturnType<typeof handleMessage> | null } = { stop: null };
  const fetchHook = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!s.stop && at(init?.method ?? "GET", pathOf(input))) {
      s.stop = say(r, id, "STOP");
      for (let i = 0; i < 100 && (await optOuts(r.tenant)) === 0; i++) await new Promise((d) => setTimeout(d, 10));
    }
    return r.api.fetch(input, init);
  }) as typeof fetch;
  return { s, fetchHook };
}

describe("no TMS write after STOP", () => {
  it("STOP while the booking waits for a rate slot: the request never leaves", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await say(r, c.id, "please come tomorrow evening");
    // The key is paused after the executor's own read, so the write (and only the write) has to wait.
    const gates = r.e.TMS_KEY_GATE;
    let reads = 0;
    let stop: ReturnType<typeof handleMessage> | null = null;
    let armed = false;
    const e = {
      ...r.e,
      TMS_KEY_GATE: {
        idFromName: (n: string) => gates.idFromName(n),
        get: (id: DurableObjectId) => {
          const real = gates.get(id) as any;
          return new Proxy(real, {
            get: (_t, p) =>
              typeof real[p] !== "function" ? real[p] : async (...a: unknown[]) => {
                if (armed && !stop) {
                  stop = say(r, c.id, "STOP");
                  for (let i = 0; i < 100 && (await optOuts(r.tenant)) === 0; i++) await new Promise((d) => setTimeout(d, 10));
                }
                return real[p](...a);
              },
          });
        },
      },
    } as unknown as AppEnv;
    const fetchHook = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await r.api.fetch(input, init);
      if ((init?.method ?? "GET") === "GET" && pathOf(input).startsWith("/v1/shipments/") && ++reads === 2) armed = true;
      return res;
    }) as typeof fetch;
    const yes = await handleMessage(e, { ...r.deps, fetch: fetchHook }, r.tenant, c.id, "yes");
    expect(stop).not.toBeNull();
    expect(yes).toEqual({ kind: "ok", messages: [] });
    expect(await stop!).toEqual(oneConfirmation);
    expect(r.api.requests.filter((q) => q.method === "POST").map((q) => q.path.split("/").pop())).toEqual(["opt-out"]);
    expect(await one("SELECT status, last_error_code AS code FROM shipment_actions WHERE shipment_id = ? AND action_type = 'reattempt'", c.shipmentId)).toEqual({ status: "cancelled", code: "OPTED_OUT" });
    expect(await confirmations(r, c.id)).toBe(1);
  });
});

describe("no reply after STOP", () => {
  it("STOP during the final eligibility reads: the reply is dropped and STOP gets its one confirmation", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    let lookups = 0;
    const { s, fetchHook } = stopWhen(r, c.id, (m, p) => m === "GET" && p.startsWith("/v1/shipments/") && ++lookups === 2);
    expect(await say(r, c.id, "please come tomorrow evening", { fetch: fetchHook })).toEqual({ kind: "ok", messages: [] });
    expect(await s.stop!).toEqual(oneConfirmation);
    expect(await texts(r, c.id)).toHaveLength(2); // opener, confirmation
    expect((await r.conv(c.id))!.state).toBe("opted_out");
  });

  it("STOP landing just before the commit itself: nothing of the reply is stored", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    let stop: ReturnType<typeof handleMessage> | null = null;
    const beforeCommit = async () => {
      if (stop) return;
      stop = say(r, c.id, "STOP");
      for (let i = 0; i < 100 && (await optOuts(r.tenant)) === 0; i++) await new Promise((d) => setTimeout(d, 10));
    };
    expect(await say(r, c.id, "please come tomorrow evening", { beforeCommit })).toEqual({ kind: "ok", messages: [] });
    expect(await stop!).toEqual(oneConfirmation);
    expect(await events(c.id, "readback_sent")).toBe(0);
    expect(await texts(r, c.id)).toHaveLength(2);
  });

  it("an opt-out that lands while a chat is being opened: no opener and no reminder", async () => {
    const r = await productionRig();
    const phone = "+919812300077";
    const n = r.api.addNdr(r.ndr({ brand: "FakeStyle", customer: { name: "Synthetic Person", phone, preferred_language: "en" } }));
    const other = await r.added({ brand: "FakeStyle", customer: { name: "Synthetic Person", phone, preferred_language: "en" } });
    const who = await one("SELECT ci.identifier_hmac AS h, s.brand_id AS b FROM shipments s JOIN customer_identifiers ci ON ci.customer_id = s.customer_id WHERE s.id = ?", other.shipmentId);
    const db = new Proxy(env.DB, {
      get(t, p) {
        if (p !== "batch") return typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p];
        return async (stmts: D1PreparedStatement[]) => {
          if (await env.DB.prepare("SELECT 1 FROM ndr_cases WHERE ndr_id = ? AND eligibility_checked_at IS NULL").bind(n.ndr_id).first())
            await env.DB.prepare("INSERT OR IGNORE INTO customer_opt_outs (id, tenant_id, brand_id, scope, contact_hmac, source, created_at) VALUES (?, ?, ?, 'contact', ?, 'stop_command', 1)").bind(`oo_${n.ndr_id}`, r.tenant, who.b, who.h).run();
          return t.batch(stmts);
        };
      },
    });
    const res = await startConversation({ ...r.e, DB: db } as AppEnv, r.deps, { tenantId: r.tenant, tenantKind: "production", apiKey: r.key, awb: n.awb, channel: "chat" });
    expect(await optOuts(r.tenant)).toBe(1);
    expect(res).toMatchObject({ kind: "ok", messages: [] });
    const id = (res as { conversationId: string }).conversationId;
    expect((await r.conv(id))!.state).toBe("opted_out");
    expect(await texts(r, id)).toEqual([]);
    expect(await count("SELECT COUNT(*) AS n FROM reminder_jobs WHERE conversation_id = ?", id)).toBe(0);
  });
});

describe("exactly one confirmation", () => {
  it.each([
    ["the TMS is down", async (r: Rig) => void (r.api.lookupFailures = 1_000)],
    ["the credential is unusable", async (r: Rig) => void (await env.DB.prepare("UPDATE tms_credentials SET revoked_at = 1 WHERE tenant_id = ?").bind(r.tenant).run())],
    ["an operator holds the chat", async (r: Rig, c: Case) => void (await take(r, c.id))],
    ["the chat was escalated", async (_r: Rig, c: Case) => void (await env.DB.prepare("UPDATE conversations SET state = 'escalated' WHERE id = ?").bind(c.id).run())],
  ])("when %s", async (_name, arrange) => {
    const r = await consoleRig();
    const c = await r.opened();
    await arrange(r, c);
    expect(await say(r, c.id, "STOP")).toEqual(oneConfirmation);
    expect(await say(r, c.id, "STOP")).toEqual({ kind: "ok", messages: [] });
    expect(await say(r, c.id, "unsubscribe")).toEqual({ kind: "ok", messages: [] });
    expect(await confirmations(r, c.id)).toBe(1);
    expect(await optOuts(r.tenant)).toBe(1);
  });

  it("two STOPs at once: one confirmation", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const out = await Promise.all([say(r, c.id, "STOP"), say(r, c.id, "stop")]);
    expect(out.flatMap((o) => (o.kind === "ok" ? o.messages : ["error"]))).toHaveLength(1);
    expect(await confirmations(r, c.id)).toBe(1);
  });

  it("STOP that could not get its turn is stored, and confirmed with the next message", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await env.DB.prepare("UPDATE conversations SET lease_owner = 'busy', lease_expires_at = ? WHERE id = ?").bind(Date.now() + 60_000, c.id).run();
    expect(await say(r, c.id, "STOP", { lockWaitMs: 50 })).toMatchObject({ kind: "error", status: 409, code: "OPT_OUT_SAVED" });
    expect(await optOuts(r.tenant)).toBe(1);
    await env.DB.prepare("UPDATE conversations SET lease_owner = NULL, lease_expires_at = NULL WHERE id = ?").bind(c.id).run();
    expect(await say(r, c.id, "is anyone there?")).toEqual(oneConfirmation);
    expect(await say(r, c.id, "STOP")).toEqual({ kind: "ok", messages: [] });
    expect(await confirmations(r, c.id)).toBe(1);
  });

  it("a takeover that lands during the STOP turn does not lose the confirmation", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    let done = false;
    const beforeCommit = async () => {
      if (done) return;
      done = true;
      await env.DB.prepare("UPDATE conversations SET version = version + 1, lease_owner = NULL, lease_expires_at = NULL, lease_fence = lease_fence + 1 WHERE id = ?").bind(c.id).run();
    };
    expect(await say(r, c.id, "STOP", { beforeCommit })).toEqual(oneConfirmation);
    expect(await confirmations(r, c.id)).toBe(1);
    expect(await events(c.id, "message_inbound")).toBe(1);
  });

  it("an opt-out an operator recorded is not confirmed again in the chat", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    expect((await act(r, c.caseId, { type: "opt_out" })).status).toBe(200);
    expect(await say(r, c.id, "STOP")).toEqual({ kind: "ok", messages: [] });
  });

  it("the confirmation is in the language of the message", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const out = await say(r, c.id, "मुझे मैसेज मत भेजो");
    expect(out).toEqual({ kind: "ok", messages: [expect.stringMatching(/[ऀ-ॿ]/)] });
  });
});

describe("mixed messages, through the conversation", () => {
  it.each(["Don't call me before 5 pm. STOP", "Don't call me before 5 pm STOP"])("%j is an opt-out, also while an operator holds the chat", async (text) => {
    const r = await consoleRig();
    const [a, b] = [await r.opened(), await r.opened()];
    await take(r, b.id);
    for (const c of [a, b]) expect(await say(r, c.id, text)).toEqual(oneConfirmation);
    expect(await optOuts(r.tenant)).toBe(2);
  });

  it.each([
    ["Stop, don't call me", ["please come tomorrow evening", "yes"], "reattempt"],
    ["near bus stop, Ring Road", ["please come tomorrow evening", "yes"], "reattempt"],
    // An address: the chat asks for its fields one by one, so the customer completes the correction.
    ["Flat 5 near bus stop ring road", ["Flat 5, Ring Road", "near bus stop", "400013", "yes"], "address_update"],
  ])("%j is not an opt-out, and the customer gets what they came for", async (text, rest, action) => {
    const r = await consoleRig();
    const c = await r.opened();
    const gates = env.TMS_KEY_GATE; // three turns need more than one key's budget per minute
    r.e.TMS_KEY_GATE = { idFromName: () => gates.idFromName(crypto.randomUUID()), get: (id: DurableObjectId) => gates.get(id) } as unknown as AppEnv["TMS_KEY_GATE"];
    await say(r, c.id, text);
    expect(await optOuts(r.tenant)).toBe(0);
    r.api.tms.allServiceable = true;
    for (const t of rest) await say(r, c.id, t);
    expect(await optOuts(r.tenant)).toBe(0);
    expect(r.api.writes().map((w) => w.actionType)).toEqual([action]);
    expect((await r.conv(c.id))!.state).toBe("verified_closed");
  });

  it("'no, don't call me' at a readback cancels the booking and stores the preference", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await say(r, c.id, "please come tomorrow evening");
    await say(r, c.id, "no, don't call me before 5 pm");
    await say(r, c.id, "ok");
    expect(r.api.writes()).toEqual([]);
    expect(await one("SELECT kind, until_at FROM contact_preferences WHERE tenant_id = ?", r.tenant)).toEqual({ kind: "no_call", until_at: Date.parse("2026-12-23T17:00:00+05:30") });
    expect(await optOuts(r.tenant)).toBe(0);
    const view = await r.operator.call("GET", `/cases/${c.caseId}`);
    expect(view.body.shipment.contact).toEqual({ noCalls: true, noCallsUntil: Date.parse("2026-12-23T17:00:00+05:30"), held: false, holdUntil: null, noChannels: [], frequency: null });
    r.clock.set(Date.parse("2026-12-23T17:00:00+05:30"));
    expect((await r.operator.call("GET", `/cases/${c.caseId}`)).body.shipment.contact).toEqual({ noCalls: false, noCallsUntil: null, held: false, holdUntil: null, noChannels: [], frequency: null });
  });
});

describe("no phone on record (production)", () => {
  /** A production chat whose NDR carries no usable phone; an operator holds it. */
  async function noPhone() {
    const r = await productionRig();
    await credentialStore(r.e).put(r.tenant, r.key, r.clock.now(), { activate: true });
    const customer = { name: "Synthetic Person", phone: "unknown", preferred_language: "en" as const };
    const make = async () => {
      const k = await r.added({ brand: "FakeStyle", customer });
      const res = await startConversation(r.e, r.deps, { tenantId: r.tenant, tenantKind: "production", apiKey: r.key, awb: k.awb, channel: "chat" });
      return { ...k, id: (res as { conversationId: string }).conversationId };
    };
    const c = await make();
    expect(await one("SELECT contact_hmac AS h FROM conversations WHERE id = ?", c.id)).toEqual({ h: null });
    return { r, c, make };
  }
  const row = (t: string) => one("SELECT scope, contact_hmac, shipment_id FROM customer_opt_outs WHERE tenant_id = ?", t);

  it("STOP is stored for the shipment, survives a TMS outage, and blocks the operator's message and booking", async () => {
    const { r, c } = await noPhone();
    expect((await take(r, c.id)).status).toBe(200);
    r.api.lookupFailures = 1_000;
    expect(await say(r, c.id, "STOP")).toEqual(oneConfirmation);
    expect(await row(r.tenant)).toEqual({ scope: "shipment", contact_hmac: null, shipment_id: c.shipmentId });
    const sent = await r.operator.call("POST", `/conversations/${c.id}/messages`, { requestId: crypto.randomUUID(), text: "Hello" });
    expect(sent.body.error.code).toBe("OPTED_OUT");
    expect((await act(r, c.caseId, { type: "reattempt", date: "2026-12-24", slot: "evening" })).body.error.code).toBe("OPTED_OUT");
  });

  it("it covers that shipment only and is shown as such", async () => {
    const { r, c, make } = await noPhone();
    const sibling = await make();
    await take(r, c.id);
    await say(r, c.id, "STOP");
    const scope = async (caseId: string) => (await r.operator.call("GET", `/cases/${caseId}`)).body.shipment.optOutScope;
    expect([await scope(c.caseId), await scope(sibling.caseId)]).toEqual(["shipment", null]);
    expect((await take(r, sibling.id)).status).toBe(200);
  });

  it("a new chat for the shipment sends nothing, and an operator opt-out works the same way", async () => {
    const { r, make } = await noPhone();
    const c = await make();
    const res = await act(r, c.caseId, { type: "opt_out" });
    expect(res.status).toBe(200);
    expect(await row(r.tenant)).toEqual({ scope: "shipment", contact_hmac: null, shipment_id: c.shipmentId });
    await env.DB.prepare("DELETE FROM shipment_actions WHERE shipment_id = ?").bind(c.shipmentId).run().catch(() => undefined);
    r.api.tms.shipments.get(c.awb)!.opted_out = false;
    await env.DB.prepare("UPDATE shipments SET opted_out = 0 WHERE id = ?").bind(c.shipmentId).run();
    // The next attempt of the same shipment, now with a phone.
    const n = r.api.ndrs.get(c.awb)!;
    n.ndr = { ...n.ndr, ndr_id: `${n.ndr.ndr_id}_2`, attempt_no: 2, customer: { ...n.ndr.customer, phone: "+919812300078" } };
    n.status = "open";
    const again = await startConversation(r.e, r.deps, { tenantId: r.tenant, tenantKind: "production", apiKey: r.key, awb: c.awb, channel: "chat" });
    expect(again).toMatchObject({ kind: "ok", messages: [], eligibility: { eligible: false } });
  });

  it("a time-bound wish is kept for the shipment too", async () => {
    const { r, c } = await noPhone();
    await take(r, c.id);
    await say(r, c.id, "Don't message me until 5 pm");
    expect(await one("SELECT scope, kind FROM contact_preferences WHERE tenant_id = ?", r.tenant)).toEqual({ scope: "shipment", kind: "hold" });
  });
});

describe("an opt-out that cannot be stored fails closed", () => {
  /** D1 refuses every insert into customer_opt_outs. */
  const brokenDb = () =>
    new Proxy(env.DB, {
      get(t, p) {
        if (p === "prepare")
          return (sql: string) => {
            if (/INSERT[^(]*customer_opt_outs/i.test(sql)) throw new Error("D1_ERROR: storage unavailable");
            return t.prepare(sql);
          };
        return typeof (t as any)[p] === "function" ? (t as any)[p].bind(t) : (t as any)[p];
      },
    });

  it("STOP: a retryable error, no confirmation, no TMS call, nothing recorded as done; the resend works", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const before = r.api.requests.length;
    expect(await handleMessage({ ...r.e, DB: brokenDb() } as AppEnv, r.deps, r.tenant, c.id, "STOP")).toMatchObject({ kind: "error", status: 503, code: "OPT_OUT_NOT_RECORDED" });
    expect(r.api.requests.length).toBe(before);
    expect([await optOuts(r.tenant), await confirmations(r, c.id), await events(c.id, "opt_out_recorded"), await events(c.id, "message_inbound")]).toEqual([0, 0, 0, 0]);
    expect(await say(r, c.id, "STOP")).toEqual(oneConfirmation);
  });

  it("operator opt-out: refused with the same code, and the same request can be repeated", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const id = crypto.randomUUID();
    const real = r.e.DB;
    r.e.DB = brokenDb();
    const res = await act(r, c.caseId, { type: "opt_out" }, id);
    r.e.DB = real;
    expect([res.status, res.body.error.code]).toEqual([503, "OPT_OUT_NOT_RECORDED"]);
    expect(r.api.writes()).toEqual([]);
    expect((await act(r, c.caseId, { type: "opt_out" }, id)).status).toBe(200);
    expect(await optOuts(r.tenant)).toBe(1);
  });
});

describe("a write already submitted keeps its real outcome", () => {
  it("an operator opt-out during the agent's booking: the booking is on the timeline and in the shipment mirror", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await say(r, c.id, "please come tomorrow evening");
    let done = false;
    const fetchHook = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await r.api.fetch(input, init);
      if (!done && init?.method === "POST" && pathOf(input).endsWith("/reattempt")) {
        done = true;
        await act(r, c.caseId, { type: "opt_out" });
      }
      return res;
    }) as typeof fetch;
    const yes = await say(r, c.id, "yes", { fetch: fetchHook });
    expect(yes.kind === "ok" ? yes.messages : []).toEqual([]);
    expect(await one("SELECT status FROM shipment_actions WHERE shipment_id = ? AND action_type = 'reattempt'", c.shipmentId)).toEqual({ status: "verified" });
    expect(await one("SELECT status, next_attempt_date AS d FROM shipments WHERE id = ?", c.shipmentId)).toEqual({ status: "REATTEMPT_SCHEDULED", d: "2026-12-24" });
    expect(await count("SELECT COUNT(*) AS n FROM shipment_timeline WHERE shipment_id = ? AND event_type = 'action_verified' AND json_extract(detail_json, '$.action_type') = 'reattempt'", c.shipmentId)).toBe(1);
    expect((await r.conv(c.id))!.state).toBe("opted_out");
  });
});

describe("recovery without the deployment's TMS key", () => {
  it.each([
    ["no key", { TMS_API_KEY: undefined }, "NO_TMS_KEY"],
    ["no tenant id", { TMS_TENANT_ID: undefined }, "TENANT_CONFIG:TMS_TENANT_ID"],
  ])("%s: stale actions are settled with each tenant's own credential", async (_n, over, skipped) => {
    const r = await productionRig();
    await credentialStore(r.e).put(r.tenant, r.key, r.clock.now(), { activate: true });
    const k = await r.added();
    const id = await stale(r.tenant, k, r.clock.now(), ACTION_LEASE_MS);
    await r.api.tms.write("reattempt", k.awb, { date: "2026-12-24", slot: "evening", note: "x" }, "landed");
    const report = await runScheduled({ ...r.e, TMS_API_KEY: r.key, TMS_TENANT_ID: r.tenant, ...over } as AppEnv, r.clock, { fetch: r.api.fetch, sleep: async () => undefined });
    expect(report).toMatchObject({ skipped, recovered: 1 });
    expect(await one("SELECT status FROM shipment_actions WHERE id = ?", id)).toEqual({ status: "verified" });
    expect(r.api.requests.filter((q) => q.method === "POST")).toEqual([]);
  });
});
