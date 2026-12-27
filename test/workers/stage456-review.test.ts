/** Fixes from the reviews of the Stage 4 + 5 + 6 merge. Synthetic data, fake TMS only. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createChatLink } from "../../src/worker/chat/link";
import { encryptField } from "../../src/domain/privacy/crypto";
import { fireTimer, handleMessage } from "../../src/worker/conversations/service";
import { NdrIngestor } from "../../src/worker/ingest/ndr-ingestor";
import { runScheduled } from "../../src/worker/jobs/scheduled";
import { ensureTenant } from "../../src/worker/tms/client-factory";
import type { TmsNdrEvent } from "../../src/shared/contracts/tms";
import { post, WED_10_IST } from "./support/eval-rig";
import { consoleRig } from "./support/console-rig";

type Rig = Awaited<ReturnType<typeof consoleRig>>;
type Case = Awaited<ReturnType<Rig["opened"]>>;
const MIN = 60_000;
const take = (r: Rig, id: string) => r.operator.call("POST", `/conversations/${id}/takeover`, {});
const release = (r: Rig, id: string) => r.operator.call("POST", `/conversations/${id}/release`, {});
const act = (r: Rig, caseId: string, action: unknown) => r.operator.call("POST", `/cases/${caseId}/actions`, { requestId: crypto.randomUUID(), action });
const reattempt = { type: "reattempt", date: "2026-12-24", slot: "evening" };
const one = async <T>(sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).first<T>())!;
const suppress = (r: Rig, c: Case) =>
  env.DB.prepare("INSERT INTO customer_opt_outs (id, tenant_id, brand_id, scope, shipment_id, source, created_at) SELECT ?, tenant_id, brand_id, 'shipment', id, 'operator', ? FROM shipments WHERE id = ?").bind(crypto.randomUUID(), r.clock.now(), c.shipmentId).run();
const chatFor = async (r: Rig, id: string) => {
  const token = await createChatLink(r.e.CHAT_LINK_SECRET!, { tenantId: r.tenant, conversationId: id }, r.clock.now() + 60 * MIN);
  return async (path: string, body?: unknown) => {
    const init: RequestInit = body === undefined ? {} : post(body);
    const x = await r.app.request(`/api/chat${path}`, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}` } }, r.e);
    return { status: x.status, body: (await x.json()) as any };
  };
};
/** A later attempt of the same shipment, ingested as its own case. */
async function nextAttempt(r: Rig, c: Case): Promise<string> {
  const n: TmsNdrEvent = { ...c.n, ndr_id: `${c.n.ndr_id}_2`, attempt_no: c.n.attempt_no + 1 };
  await new NdrIngestor(env.DB, { dataKeyB64: r.e.DATA_ENCRYPTION_KEY!, identityHmacKeyB64: r.e.IDENTITY_HMAC_KEY! }).ingest(r.tenant, [n], "poll", "open", r.clock.now());
  return (await one<{ id: string }>("SELECT id FROM ndr_cases WHERE tenant_id = ? AND ndr_id = ?", r.tenant, n.ndr_id)).id;
}

describe("the agent's write is re-checked at the moment of writing", () => {
  /** Runs `during` at the executor's own fresh read: after every earlier check, just before the write. */
  const confirmWhile = async (r: Rig, c: Case, during: () => Promise<unknown>) => {
    await r.say(c.id, "please come tomorrow evening");
    let reads = 0;
    const fetchHook = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname.startsWith("/v1/shipments/") && (init?.method ?? "GET") === "GET" && ++reads === 2) await during();
      return r.api.fetch(input, init);
    }) as typeof fetch;
    return handleMessage(r.e, { ...r.deps, fetch: fetchHook }, r.tenant, c.id, "yes");
  };

  it("a takeover that lands during the confirmed turn stops the write", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await confirmWhile(r, c, () => take(r, c.id));
    expect(r.api.writes(c.n.awb)).toEqual([]);
    expect((await r.conv(c.id))!.state).toBe("human_takeover");
  });

  it("a takeover recorded in D1 stops the write even when the actor was never told", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await confirmWhile(r, c, () => env.DB.prepare("UPDATE conversations SET state = 'human_takeover', version = version + 1, lease_fence = lease_fence + 1 WHERE id = ?").bind(c.id).run());
    expect(r.api.writes(c.n.awb)).toEqual([]);
    expect((await r.conv(c.id))!.state).toBe("human_takeover");
  });

  it("an opt-out that lands during the confirmed turn stops the write and any reply", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const out = await confirmWhile(r, c, () => suppress(r, c));
    expect(r.api.writes(c.n.awb)).toEqual([]);
    expect(out).toEqual({ kind: "ok", messages: [] });
    expect((await r.conv(c.id))!.state).toBe("opted_out");
  });
});

describe("opt-out always holds", () => {
  it("an operator opt-out is recorded even when no TMS credential is usable", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await env.DB.prepare("UPDATE tms_credentials SET revoked_at = 1 WHERE tenant_id = ?").bind(r.tenant).run();
    const res = await act(r, c.caseId, { type: "opt_out" });
    expect([res.status, res.body.error.code]).toEqual([503, "OPT_OUT_LOCAL_ONLY"]);
    expect((await r.conv(c.id))!.state).toBe("opted_out");
    expect((await one<{ n: number }>("SELECT COUNT(*) AS n FROM customer_opt_outs WHERE tenant_id = ?", r.tenant)).n).toBe(1);
  });

  it("a natural-language opt-out during a takeover is honoured like STOP", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await take(r, c.id);
    await r.say(c.id, "please do not message me again");
    const sent = await r.operator.call("POST", `/conversations/${c.id}/messages`, { requestId: crypto.randomUUID(), text: "Are you sure?" });
    expect(sent.body.error.code).toBe("OPTED_OUT");
    expect(r.api.writes(c.n.awb).map((w) => w.actionType)).toEqual(["opt_out"]);
    await release(r, c.id);
    expect((await r.conv(c.id))!.state).toBe("opted_out");
  });

  it("an operator booking is refused when the fresh TMS read shows an opt-out we did not know", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await take(r, c.id);
    r.api.tms.shipments.get(c.n.awb)!.opted_out = true;
    const res = await act(r, c.caseId, reattempt);
    expect([res.body.outcome, res.body.code]).toEqual(["failed", "OPTED_OUT"]);
    expect(r.api.requests.filter((q) => q.method === "POST")).toEqual([]); // refused by us, not by the TMS
    expect(r.api.writes(c.n.awb)).toEqual([]);
  });

  it("a shipment marked opted out only in our copy ends the reminder instead of retrying it forever", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await env.DB.prepare("UPDATE shipments SET opted_out = 1 WHERE id = ?").bind(c.shipmentId).run();
    r.clock.set(WED_10_IST + 300 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, c.id)).toEqual({ kind: "done", result: "SUPPRESSED" });
    expect((await r.conv(c.id))!.reminder_count).toBe(0);
  });

  it("an opt-out landing just before a reminder is stored stops the reminder", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    r.clock.set(WED_10_IST + 300 * MIN);
    let done = false;
    await fireTimer(r.e, { ...r.deps, beforeCommit: async () => { if (!done) { done = true; await suppress(r, c); } } }, r.tenant, c.id);
    expect((await r.messages(c.id)).filter((m) => m.direction === "outbound")).toHaveLength(1);
    expect((await r.conv(c.id))!.reminder_count).toBe(0);
  });
});

describe("a quick reply confirms only the readback it was shown with", () => {
  it("a stale yes is refused and writes nothing; the current one works", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const chat = await chatFor(r, c.id);
    const first = (await chat("/messages", { text: "please come tomorrow evening" })).body;
    expect(first.phase).toBe("confirm");
    const second = (await chat("/messages", { text: "I don't want it, please return it" })).body;
    expect(second.phase).toBe("confirm");
    expect(second.readback).not.toBe(first.readback);
    const stale = await chat("/messages", { text: "Yes, correct", readback: first.readback });
    expect([stale.status, stale.body.error.code]).toEqual([409, "TURN_SUPERSEDED"]);
    expect(r.api.writes(c.n.awb)).toEqual([]);
    expect((await chat("/messages", { text: "Yes, correct", readback: second.readback })).body.phase).toBe("done");
    expect(r.api.writes(c.n.awb).map((w) => w.actionType)).toEqual(["rto"]);
  });

  it("STOP is honoured whatever readback the page shows", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const chat = await chatFor(r, c.id);
    expect((await chat("/messages", { text: "STOP", readback: 999 })).body.phase).toBe("stopped");
  });
});

describe("a newly given address stays private", () => {
  const FIRST = { line1: "Rose Villa", landmark: "Quiet Temple" };
  it("is not sent to the model when the customer repeats it", async () => {
    const r = await consoleRig();
    const c = await r.opened({ reason_code: "ADDRESS_ISSUE" });
    const chat = await chatFor(r, c.id);
    expect((await chat("/address", { ...FIRST, pincode: "560037" })).body.phase).toBe("confirm");
    await chat("/messages", { text: "Rose Villa is right but come tomorrow morning" });
    expect(r.spy.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(r.spy.requests)).not.toMatch(/rose villa/i);
  });

  it("is hidden in the masked console view even after it was replaced", async () => {
    const r = await consoleRig();
    const c = await r.opened({ reason_code: "ADDRESS_ISSUE" });
    const chat = await chatFor(r, c.id);
    await chat("/address", { ...FIRST, pincode: c.n.address.pincode });
    await chat("/address", { line1: "9 Blue House", landmark: "Old Library", pincode: c.n.address.pincode });
    const text = JSON.stringify((await r.operator.call("GET", `/cases/${c.caseId}`)).body);
    for (const v of ["Rose Villa", "Quiet Temple", "Blue House", "Old Library"]) expect(text).not.toContain(v);
  });
});

describe("operator actions belong to the live case", () => {
  it("an older case of the shipment takes no recovery write, but an opt-out still works", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await take(r, c.id);
    await nextAttempt(r, c);
    const res = await act(r, c.caseId, reattempt);
    expect([res.status, res.body.error.code]).toEqual([409, "CASE_SUPERSEDED"]);
    expect(r.api.writes(c.n.awb)).toEqual([]);
    expect((await act(r, c.caseId, { type: "opt_out" })).status).toBe(200);
  });

  it("a live agent chat on another case of the shipment must be taken over first", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const newer = await nextAttempt(r, c);
    expect((await act(r, newer, reattempt)).body.error.code).toBe("TAKEOVER_REQUIRED");
  });

  it("an unresolved operator write flags the case, and release does not hand it to the agent", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await take(r, c.id);
    r.api.tms.injectWriteFault(...Array<"server_error_before_apply">(6).fill("server_error_before_apply"));
    expect((await act(r, c.caseId, reattempt)).body.outcome).toBe("needs_human_review");
    expect((await one<{ status: string }>("SELECT status FROM ndr_cases WHERE id = ?", c.caseId)).status).toBe("needs_ops_review");
    await release(r, c.id);
    expect((await r.conv(c.id))!.state).toBe("needs_ops_review");
  });

  it("a resolved case is no longer listed as escalated", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await env.DB.prepare("UPDATE conversations SET state = 'escalated' WHERE id = ?").bind(c.id).run();
    await env.DB.prepare("UPDATE ndr_cases SET status = 'escalated' WHERE id = ?").bind(c.caseId).run();
    const n = async (q: string) => (await r.operator.call("GET", `/cases?escalated=${q}`)).body.total;
    expect(await n("true")).toBe(1);
    expect((await act(r, c.caseId, reattempt)).body.outcome).toBe("verified");
    expect([await n("true"), await n("false")]).toEqual([0, 1]);
  });

  it("the case view keeps the newest ledger actions", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    for (let i = 0; i < 16; i++) {
      const id = `act_many_${r.tenant}_${i}`;
      await env.DB.prepare(
        `INSERT INTO shipment_actions (id, tenant_id, shipment_id, case_id, awb, action_type, action_version, idempotency_key, payload_hash, payload_ct, status, created_by, created_at, updated_at)
         SELECT ?1, ?2, ?3, ?4, ?5, 'reattempt', ?6, 'dr1-' || ?1, ?7, ?8, 'cancelled', 'agent', ?6, ?6`,
      ).bind(id, r.tenant, c.shipmentId, c.caseId, c.n.awb, i + 1, "b".repeat(64), await encryptField(env.DATA_ENCRYPTION_KEY!, "{}", `shipment_action:v1:${r.tenant}:${id}`)).run();
    }
    const ids = (await r.operator.call("GET", `/cases/${c.caseId}`)).body.actions.map((a: { id: string }) => a.id);
    expect(ids).toHaveLength(15);
    expect(ids.at(-1)).toMatch(/_15$/);
  });
});

describe("recovery of an interrupted write", () => {
  const BODY = { date: "2026-12-24", slot: "evening", note: "x" };
  async function productionRig() {
    const tenant = `tnt_rec_${crypto.randomUUID().slice(0, 8)}`;
    await ensureTenant(env.DB, tenant, "production", "Synthetic", WED_10_IST, "TMS_TENANT_ID");
    const r = await consoleRig({ tenant, kind: "production", role: "ops_lead" });
    await env.DB.prepare("UPDATE shipment_actions SET lease_until = NULL WHERE lease_until IS NOT NULL").run(); // other suites' rows
    const cron = (fetchHook: typeof fetch = r.api.fetch) => runScheduled({ ...r.e, TMS_API_KEY: r.key, TMS_TENANT_ID: tenant }, r.clock, { fetch: fetchHook, sleep: async () => undefined });
    const added = async () => {
      const n = r.api.addNdr(r.ndr());
      await new NdrIngestor(env.DB, { dataKeyB64: r.e.DATA_ENCRYPTION_KEY!, identityHmacKeyB64: r.e.IDENTITY_HMAC_KEY! }).ingest(tenant, [n], "poll", "open", r.clock.now());
      const k = await one<{ id: string; shipment_id: string }>("SELECT id, shipment_id FROM ndr_cases WHERE tenant_id = ? AND ndr_id = ?", tenant, n.ndr_id);
      return { awb: n.awb, caseId: k.id, shipmentId: k.shipment_id };
    };
    return { ...r, cron, added };
  }
  /** The Worker died mid-write: the ledger row is still in flight and its lease expired `ago` ms ago. */
  async function stale(tenant: string, k: { awb: string; caseId: string; shipmentId: string }, now: number, ago = MIN): Promise<string> {
    const id = `act_stale_${crypto.randomUUID()}`;
    await env.DB.prepare(
      `INSERT INTO shipment_actions (id, tenant_id, shipment_id, case_id, awb, action_type, action_version, idempotency_key, payload_hash, payload_ct, status, attempts, created_by, created_at, updated_at, lease_until)
       VALUES (?1, ?2, ?3, ?4, ?5, 'reattempt', 1, 'dr1-' || ?1, ?6, ?7, 'in_flight', 1, 'agent', ?8, ?8, ?8)`,
    ).bind(id, tenant, k.shipmentId, k.caseId, k.awb, "b".repeat(64), await encryptField(env.DATA_ENCRYPTION_KEY!, JSON.stringify(BODY), `shipment_action:v1:${tenant}:${id}`), now - ago).run();
    return id;
  }
  const status = async (id: string) => one<{ status: string; code: string | null }>("SELECT status, last_error_code AS code FROM shipment_actions WHERE id = ?", id);

  it("puts the outcome on the timeline and updates the case and shipment", async () => {
    const r = await productionRig();
    const k = await r.added();
    await r.api.tms.write("reattempt", k.awb, BODY, "k1"); // the TMS had applied it
    const id = await stale(r.tenant, k, r.clock.now());
    await r.cron();
    expect(await one("SELECT status, outcome FROM ndr_cases WHERE id = ?", k.caseId)).toEqual({ status: "resolved", outcome: "reattempt_scheduled" });
    expect(await one("SELECT status, next_attempt_date FROM shipments WHERE id = ?", k.shipmentId)).toEqual({ status: "REATTEMPT_SCHEDULED", next_attempt_date: "2026-12-24" });
    const ev = await one<{ actor: string; d: string }>("SELECT actor, detail_json AS d FROM shipment_timeline WHERE case_id = ? AND event_type = 'action_verified'", k.caseId);
    expect(ev.actor).toBe("system");
    expect(JSON.parse(ev.d)).toMatchObject({ action_id: id, stage: "recovery" });
  });

  it("never re-sends a booking after a verified RTO, and the shipment stays an RTO", async () => {
    const r = await productionRig();
    const k = await r.added();
    const id = await stale(r.tenant, k, r.clock.now());
    await env.DB.prepare("UPDATE shipments SET status = 'RTO_CONFIRMED', rto_verified_at = ? WHERE id = ?").bind(r.clock.now(), k.shipmentId).run();
    await r.cron();
    expect(r.api.writes(k.awb)).toEqual([]);
    expect(await status(id)).toEqual({ status: "failed", code: "RTO_TERMINAL" });
    expect((await one<{ status: string }>("SELECT status FROM shipments WHERE id = ?", k.shipmentId)).status).toBe("RTO_CONFIRMED");
    expect((await one<{ status: string }>("SELECT status FROM ndr_cases WHERE id = ?", k.caseId)).status).not.toBe("resolved");
  });

  it("one action that cannot be recovered does not stop the next", async () => {
    const r = await productionRig();
    const [a, b] = [await r.added(), await r.added()];
    for (const k of [a, b]) await r.api.tms.write("reattempt", k.awb, BODY, `k_${k.awb}`);
    const first = await stale(r.tenant, a, r.clock.now(), 2 * MIN);
    const second = await stale(r.tenant, b, r.clock.now());
    const hook = (async (input: RequestInfo | URL, init?: RequestInit) => {
      // Someone else settles the first action while it is being read: the ledger refuses our own update.
      if (new URL(String(input)).pathname.endsWith(`/shipments/${a.awb}`)) await env.DB.prepare("UPDATE shipment_actions SET status = 'failed' WHERE id = ?").bind(first).run();
      return r.api.fetch(input, init);
    }) as typeof fetch;
    await r.cron(hook);
    expect((await status(second)).status).toBe("verified");
  });

  it("another tenant's action is recovered with that tenant's own key", async () => {
    const r = await productionRig();
    const other = await consoleRig();
    const c = await other.opened();
    const id = await stale(other.tenant, { awb: c.n.awb, caseId: c.caseId, shipmentId: c.shipmentId }, r.clock.now());
    await other.api.tms.write("reattempt", c.n.awb, BODY, "k2");
    const keys = new Set<string | null>();
    const hook = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!new URL(String(input)).pathname.includes(c.n.awb)) return r.api.fetch(input, init);
      const auth = new Headers(init?.headers).get("authorization");
      keys.add(auth);
      return other.api.fetch(input, init);
    }) as typeof fetch;
    await r.cron(hook);
    expect([...keys].map((k) => k === `Bearer ${other.key}`)).toEqual([true]);
    expect((await status(id)).status).toBe("verified");
  });

  it("another tenant's action without a usable key goes to a person, with no TMS call", async () => {
    const r = await productionRig();
    const other = await consoleRig();
    const c = await other.opened();
    await env.DB.prepare("UPDATE tms_credentials SET revoked_at = 1 WHERE tenant_id = ?").bind(other.tenant).run();
    const id = await stale(other.tenant, { awb: c.n.awb, caseId: c.caseId, shipmentId: c.shipmentId }, r.clock.now());
    let calls = 0;
    await r.cron((async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).pathname.includes(c.n.awb)) calls++;
      return r.api.fetch(input, init);
    }) as typeof fetch);
    expect(calls).toBe(0);
    expect(await status(id)).toEqual({ status: "needs_human_review", code: "RECOVERY_READ_UNAVAILABLE" });
  });
});
