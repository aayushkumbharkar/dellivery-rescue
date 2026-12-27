/**
 * Stage 3 hardening: a conversation that started while its NDR was open stops automated
 * processing once the NDR closes. Before EVERY customer message of an in-progress
 * conversation the service reads the NDR and the shipment fresh (existing TMS adapter),
 * evaluates evaluateTurnEligibility, and only an eligible case reaches the engine.
 *
 * Deterministic: fetch-level fake TMS (FakeTms semantics) + fake business clock, local
 * workerd + D1 + Durable Objects, MockProvider behind a spy.
 *
 * "Confirmed closed" is modelled as the live sandbox shows it: the NDR closes because the
 * shipment was booked or RTO'd (docs/tms-sandbox-verification.md §3.5).
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { LlmRequest } from "../../src/ai/provider";
import { actorFor, fireTimer, handleMessage, type ServiceDeps } from "../../src/worker/conversations/service";
import { ConversationRepository } from "../../src/worker/db/conversation-repo";
import { post, rig, WED_10_IST } from "./support/eval-rig";

const MIN = 60_000;
type Rig = ReturnType<typeof rig>;
const repo = () => new ConversationRepository(env.DB, env.DATA_ENCRYPTION_KEY!);

async function opened(r: Rig) {
  const n = r.api.addNdr(r.ndr());
  const s = await r.start(n.awb);
  expect(s.status).toBe(200);
  expect(s.body.messages).toHaveLength(1);
  return { n, id: s.body.conversation_id };
}

/** Closed on the TMS by an RTO: the shipment agrees with the closed NDR. */
function closeByRto(r: Rig, awb: string) {
  r.api.ndrs.get(awb)!.status = "closed";
  r.api.tms.shipments.get(awb)!.status = "RTO_CONFIRMED";
}

const conv = (r: Rig, id: string) =>
  env.DB.prepare("SELECT state, eligibility_code, reminder_status, reminder_count, last_inbound_at, version FROM conversations WHERE tenant_id = ? AND id = ?")
    .bind(r.tenant, id)
    .first<{ state: string; eligibility_code: string | null; reminder_status: string; reminder_count: number; last_inbound_at: number | null; version: number }>();
const caseRow = (r: Rig, id: string) =>
  env.DB.prepare("SELECT c.status, c.eligibility, c.eligibility_code, c.tms_status FROM ndr_cases c JOIN conversations v ON v.tenant_id = c.tenant_id AND v.case_id = c.id WHERE v.tenant_id = ? AND v.id = ?")
    .bind(r.tenant, id)
    .first<{ status: string; eligibility: string; eligibility_code: string | null; tms_status: string | null }>();
const events = async (r: Rig, id: string) =>
  (await env.DB.prepare("SELECT event_type, detail_json FROM shipment_timeline WHERE tenant_id = ? AND conversation_id = ? ORDER BY id").bind(r.tenant, id).all<{ event_type: string; detail_json: string }>()).results;
const count = async (r: Rig, id: string, type: string) => (await events(r, id)).filter((e) => e.event_type === type).length;
const jobs = async (r: Rig, id: string) =>
  (await env.DB.prepare("SELECT kind, status FROM reminder_jobs WHERE tenant_id = ? AND conversation_id = ? ORDER BY kind DESC").bind(r.tenant, id).all<{ kind: string; status: string }>()).results;
const tmsGets = (r: Rig) => r.api.requests.filter((q) => q.method === "GET").length;

/** The message is persisted (encrypted, AAD-bound) and readable server-side; no agent message followed it. */
async function expectInboundRecordedSilently(r: Rig, id: string, text: string) {
  const msgs = await repo().listMessages(r.tenant, id);
  expect(msgs.at(-1)).toMatchObject({ direction: "inbound", sender: "customer", text });
  const raw = await env.DB.prepare("SELECT body_ct, masked_body FROM messages WHERE tenant_id = ? AND conversation_id = ? ORDER BY seq DESC LIMIT 1").bind(r.tenant, id).first<{ body_ct: string; masked_body: string | null }>();
  expect(raw!.body_ct.startsWith("v1.")).toBe(true);
  expect(raw!.body_ct).not.toContain(text);
  expect(raw!.masked_body).toBeNull();
}

describe("NDR closed after the conversation started", () => {
  it("open at start, closed before the next message: silent, case + conversation ineligible, reminder cancelled, message recorded", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    closeByRto(r, n.awb);
    const providerCalls = r.spy.requests.length;

    const res = await r.say(id, "tomorrow evening please");
    expect(res).toEqual({ status: 200, body: { messages: [] } }); // existing success contract
    expect(r.spy.requests.length).toBe(providerCalls); // no AI provider call
    expect(r.api.writes()).toHaveLength(0); // no recovery action
    expect(await conv(r, id)).toMatchObject({ state: "ineligible", eligibility_code: "NDR_CLOSED", reminder_status: "cancelled" });
    expect(await caseRow(r, id)).toEqual({ status: "closed", eligibility: "ineligible", eligibility_code: "NDR_CLOSED", tms_status: "closed" });
    expect(await jobs(r, id)).toEqual([{ kind: "reminder", status: "cancelled" }]);
    expect(await actorFor(r.e, id).timerState()).toBeNull();
    await expectInboundRecordedSilently(r, id, "tomorrow evening please");
    const closed = (await events(r, id)).filter((e) => e.event_type === "conversation_closed");
    expect(closed).toHaveLength(1);
    expect(JSON.parse(closed[0]!.detail_json)).toEqual({ state: "ineligible", stage: "turn", code: "NDR_CLOSED", reason: "ndr_closed_during_conversation" });
    // The local shipment mirror reflects the fresh read.
    const sh = await env.DB.prepare("SELECT s.status FROM shipments s JOIN conversations c ON c.tenant_id = s.tenant_id AND c.shipment_id = s.id WHERE c.tenant_id = ? AND c.id = ?").bind(r.tenant, id).first<{ status: string }>();
    expect(sh!.status).toBe("RTO_CONFIRMED");

    // Every later message: recorded, silent, no TMS read, no provider, no duplicate event.
    const gets = tmsGets(r);
    expect(await r.say(id, "hello? please deliver")).toEqual({ status: 200, body: { messages: [] } });
    expect(tmsGets(r)).toBe(gets);
    expect(r.spy.requests.length).toBe(providerCalls);
    expect(await count(r, id, "conversation_closed")).toBe(1);
    await expectInboundRecordedSilently(r, id, "hello? please deliver");
    expect((await repo().listMessages(r.tenant, id)).filter((m) => m.direction === "outbound")).toHaveLength(1); // the opener only
  });

  it("closed during a pending reminder (customer writes first): no reminder ever, no duplicate events", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    expect(await jobs(r, id)).toEqual([{ kind: "reminder", status: "scheduled" }]);
    closeByRto(r, n.awb);
    expect((await r.say(id, "tomorrow evening please")).body.messages).toEqual([]);
    r.clock.set(WED_10_IST + 120 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toMatchObject({ kind: "done" });
    r.clock.set(WED_10_IST + 240 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toMatchObject({ kind: "done" });
    expect(await count(r, id, "reminder_sent")).toBe(0);
    expect(await count(r, id, "conversation_closed")).toBe(1);
    expect(await count(r, id, "reminder_suppressed")).toBe(0);
    expect(await conv(r, id)).toMatchObject({ state: "ineligible", reminder_count: 0 });
    expect((await repo().listMessages(r.tenant, id)).filter((m) => m.direction === "outbound")).toHaveLength(1);
  });

  it("closed during a pending reminder (reminder fires first): suppressed once, later messages silent, no duplicates", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    closeByRto(r, n.awb);
    r.clock.set(WED_10_IST + 120 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toEqual({ kind: "done", result: "INELIGIBLE:NDR_CLOSED" });
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toMatchObject({ kind: "done" }); // duplicate firing
    const providerCalls = r.spy.requests.length;
    expect(await r.say(id, "tomorrow evening please")).toEqual({ status: 200, body: { messages: [] } });
    expect(r.spy.requests.length).toBe(providerCalls);
    await expectInboundRecordedSilently(r, id, "tomorrow evening please");
    expect(await count(r, id, "reminder_suppressed")).toBe(1);
    expect(await count(r, id, "reminder_sent")).toBe(0);
    expect(await count(r, id, "conversation_closed")).toBe(0); // already closed by the reminder re-check
    expect(r.api.writes()).toHaveLength(0);
  });

  it("closed after the turn's eligibility check, before the reply is committed: the generated reply is suppressed (NDR_CLOSED)", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    // The NDR closes while the provider is working on the data turn (after the first check passed).
    const closing: ServiceDeps = {
      ...r.deps,
      provider: {
        name: "closing-spy",
        model: "spy",
        propose: (req: LlmRequest) => {
          closeByRto(r, n.awb);
          return r.spy.propose(req);
        },
      },
    };
    const t1 = await handleMessage(r.e, closing, r.tenant, id, "tomorrow evening please");
    expect(t1).toEqual({ kind: "ok", messages: [] }); // the readback generated with the case open is not returned
    expect(r.spy.requests.length).toBe(1); // the provider ran once (before the closure was seen)
    expect(r.api.writes()).toHaveLength(0);
    expect(await conv(r, id)).toMatchObject({ state: "ineligible", eligibility_code: "NDR_CLOSED", reminder_status: "cancelled" });
    expect(await caseRow(r, id)).toEqual({ status: "closed", eligibility: "ineligible", eligibility_code: "NDR_CLOSED", tms_status: "closed" });
    expect(await jobs(r, id)).toEqual([{ kind: "reminder", status: "cancelled" }]);
    expect((await repo().listMessages(r.tenant, id)).filter((m) => m.direction === "outbound")).toHaveLength(1); // the opener only: never committed
    await expectInboundRecordedSilently(r, id, "tomorrow evening please");
    const closed = (await events(r, id)).filter((e) => e.event_type === "conversation_closed");
    expect(closed.map((e) => JSON.parse(e.detail_json))).toEqual([{ state: "ineligible", stage: "pre_reply", code: "NDR_CLOSED", reason: "ndr_closed_during_conversation" }]);
    expect(await count(r, id, "readback_sent")).toBe(0);
    expect(await count(r, id, "message_outbound")).toBe(1);
    // The next message is silent, with no provider call and no write.
    const yes = await r.say(id, "Yes, correct");
    expect(yes).toEqual({ status: 200, body: { messages: [] } });
    expect(r.api.writes()).toHaveLength(0);
    expect(r.spy.requests.length).toBe(1);
    expect(await count(r, id, "conversation_closed")).toBe(1);
  });

  it("NDR and shipment disagree at the final check: the reply is suppressed and the case goes to Ops", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    const deps: ServiceDeps = {
      ...r.deps,
      provider: { name: "closing-spy", model: "spy", propose: (req: LlmRequest) => ((r.api.ndrs.get(n.awb)!.status = "closed"), r.spy.propose(req)) },
    };
    expect(await handleMessage(r.e, deps, r.tenant, id, "tomorrow evening please")).toEqual({ kind: "ok", messages: [] });
    expect(await conv(r, id)).toMatchObject({ state: "needs_ops_review", eligibility_code: "NDR_SHIPMENT_CONFLICT" });
    expect(await count(r, id, "escalated_to_ops")).toBe(1);
    expect(await count(r, id, "message_outbound")).toBe(1);
  });

  it("NDR still open but the shipment becomes RTO-confirmed while the reply is generated: reply suppressed, Ops once, no stale reply later", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    const deps: ServiceDeps = {
      ...r.deps,
      provider: { name: "rto-spy", model: "spy", propose: (req: LlmRequest) => ((r.api.tms.shipments.get(n.awb)!.status = "RTO_CONFIRMED"), r.spy.propose(req)) },
    };
    expect(r.api.ndrs.get(n.awb)!.status).toBe("open");
    expect(await handleMessage(r.e, deps, r.tenant, id, "tomorrow evening please")).toEqual({ kind: "ok", messages: [] });
    expect(r.api.ndrs.get(n.awb)!.status).toBe("open"); // the NDR never closed: only the shipment shows it
    expect(r.spy.requests.length).toBe(1);
    expect(r.api.writes()).toHaveLength(0);
    expect(await conv(r, id)).toMatchObject({ state: "needs_ops_review", eligibility_code: "NDR_SHIPMENT_CONFLICT", reminder_status: "cancelled" });
    expect(await caseRow(r, id)).toMatchObject({ status: "needs_ops_review", eligibility: "needs_ops_review", eligibility_code: "NDR_SHIPMENT_CONFLICT" });
    const esc = (await events(r, id)).filter((e) => e.event_type === "escalated_to_ops");
    expect(esc.map((e) => JSON.parse(e.detail_json))).toEqual([{ stage: "pre_reply", code: "NDR_SHIPMENT_CONFLICT", reason: "ineligible_during_conversation" }]);
    expect(await count(r, id, "conversation_closed")).toBe(0);
    expect(await count(r, id, "readback_sent")).toBe(0);
    expect((await repo().listMessages(r.tenant, id)).filter((m) => m.direction === "outbound")).toHaveLength(1); // opener only
    await expectInboundRecordedSilently(r, id, "tomorrow evening please");
    // Later messages: silent, no provider, no write, no second escalation.
    expect(await r.say(id, "Yes, correct")).toEqual({ status: 200, body: { messages: [] } });
    expect(r.spy.requests.length).toBe(1);
    expect(r.api.writes()).toHaveLength(0);
    expect(await count(r, id, "escalated_to_ops")).toBe(1);
    expect((await repo().listMessages(r.tenant, id)).filter((m) => m.direction === "outbound")).toHaveLength(1);
  });

  it("NDR and shipment both still eligible at the final check: the reply is committed and returned; both are re-read", async () => {
    const r = rig();
    const { id } = await opened(r);
    const from = r.api.requests.length;
    const res = await r.say(id, "tomorrow evening please");
    expect(res.status).toBe(200);
    expect(res.body.messages[0]!.text).toMatch(/evening/);
    const gets = r.api.requests.slice(from).filter((q) => q.method === "GET").map((q) => q.path);
    expect(gets.filter((p) => /^\/v1\/shipments\/[^/]+$/.test(p))).toHaveLength(2); // turn check + final check
    expect(gets.filter((p) => p === "/v1/ndr")).toHaveLength(2); // NDR lookups: turn check + final check
    expect(await count(r, id, "readback_sent")).toBe(1);
    expect(await count(r, id, "escalated_to_ops") + (await count(r, id, "conversation_closed"))).toBe(0);
  });

  it("shipment read fails at the final check (NDR lookup succeeds): no reply, the retryable error, nothing persisted", async () => {
    const r = rig();
    const { id } = await opened(r);
    const before = await conv(r, id);
    let generated = false;
    let finalLookups = 0;
    const deps: ServiceDeps = {
      ...r.deps,
      provider: { name: "gen-spy", model: "spy", propose: (req: LlmRequest) => ((generated = true), r.spy.propose(req)) },
      fetch: async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (generated && (init?.method ?? "GET") === "GET") {
          if (/\/v1\/shipments\/[^/]+$/.test(path)) return new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
          finalLookups++;
        }
        return r.api.fetch(input, init);
      },
    };
    expect(await handleMessage(r.e, deps, r.tenant, id, "tomorrow evening please")).toEqual({ kind: "error", status: 503, code: "TMS_UNAVAILABLE", retryAfterSeconds: 30 });
    expect(finalLookups).toBeGreaterThan(0); // the final NDR lookup itself succeeded
    expect(await conv(r, id)).toEqual(before);
    expect((await repo().listMessages(r.tenant, id)).map((m) => m.direction)).toEqual(["outbound"]);
    expect(await jobs(r, id)).toEqual([{ kind: "reminder", status: "scheduled" }]);
    expect(await count(r, id, "conversation_closed") + (await count(r, id, "escalated_to_ops"))).toBe(0);
    expect(r.logs.join("\n")).toContain("turn_final_eligibility_unknown");
    const again = await r.say(id, "tomorrow evening please");
    expect(again.body.messages[0]!.text).toMatch(/evening/);
  });

  it("NDR lookup fails at the final check: no reply, the retryable error, nothing persisted; the resend is answered", async () => {
    const r = rig();
    const { id } = await opened(r);
    const before = await conv(r, id);
    const failing: ServiceDeps = {
      ...r.deps,
      provider: { name: "failing-spy", model: "spy", propose: (req: LlmRequest) => ((r.api.lookupFailures = 100), r.spy.propose(req)) },
    };
    expect(await handleMessage(r.e, failing, r.tenant, id, "tomorrow evening please")).toEqual({ kind: "error", status: 503, code: "TMS_UNAVAILABLE", retryAfterSeconds: 30 });
    expect(await conv(r, id)).toEqual(before); // not closed, not advanced
    expect((await repo().listMessages(r.tenant, id)).map((m) => m.direction)).toEqual(["outbound"]);
    expect(await jobs(r, id)).toEqual([{ kind: "reminder", status: "scheduled" }]);
    expect(await count(r, id, "conversation_closed")).toBe(0);
    expect(r.logs.join("\n")).toContain("turn_final_eligibility_unknown");
    r.api.lookupFailures = 0;
    const again = await r.say(id, "tomorrow evening please");
    expect(again.body.messages[0]!.text).toMatch(/evening/);
  });

  it("closed between the gate and the write of a confirmation: the executor's fresh read blocks the write; the reply is suppressed", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    expect((await r.say(id, "tomorrow evening please")).status).toBe(200);
    let armed = true;
    const deps: ServiceDeps = {
      ...r.deps,
      fetch: async (input, init) => {
        const res = await r.api.fetch(input, init);
        // Right after the gate's shipment read (case still open), the TMS closes it by RTO.
        if (armed && (init?.method ?? "GET") === "GET" && /\/v1\/shipments\/[^/]+$/.test(new URL(String(input)).pathname)) {
          armed = false;
          closeByRto(r, n.awb);
        }
        return res;
      },
    };
    const out = await handleMessage(r.e, deps, r.tenant, id, "Yes, correct");
    expect(out).toEqual({ kind: "ok", messages: [] });
    expect(r.api.writes()).toHaveLength(0);
    expect(await conv(r, id)).toMatchObject({ state: "ineligible", eligibility_code: "NDR_CLOSED" });
    expect(await count(r, id, "policy_denied")).toBe(1); // the blocked action is still on the timeline, once
    expect(await count(r, id, "conversation_closed")).toBe(1);
    expect((await repo().listMessages(r.tenant, id)).filter((m) => m.direction === "outbound")).toHaveLength(2); // opener + readback
    expect((await r.say(id, "hello?")).body.messages).toEqual([]);
    expect(r.api.writes()).toHaveLength(0);
  });

  it("finished conversation whose NDR then closed (our verified booking closes it): silent, outcome kept, one event, no further reads", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    await r.say(id, "tomorrow evening please");
    expect((await r.say(id, "Yes, correct")).body.messages[0]!.text).toMatch(/^Done/);
    expect(r.api.ndrs.get(n.awb)!.status).toBe("closed"); // as the live TMS does after a reattempt
    const providerCalls = r.spy.requests.length;
    expect(await r.say(id, "thank you, what time will it come?")).toEqual({ status: 200, body: { messages: [] } });
    expect(await conv(r, id)).toMatchObject({ state: "verified_closed", eligibility_code: "NDR_CLOSED" });
    expect(await caseRow(r, id)).toMatchObject({ status: "resolved", tms_status: "closed" }); // the outcome is not rewritten
    const gets = tmsGets(r);
    expect(await r.say(id, "hello?")).toEqual({ status: 200, body: { messages: [] } });
    expect(tmsGets(r)).toBe(gets);
    const closed = (await events(r, id)).filter((e) => e.event_type === "conversation_closed");
    expect(closed.map((e) => JSON.parse(e.detail_json).reason)).toEqual([undefined, "ndr_closed_after_conversation_end"]); // the verified close + one closure note
    expect(r.spy.requests.length).toBe(providerCalls);
    expect(r.api.writes()).toHaveLength(1);
    await expectInboundRecordedSilently(r, id, "hello?");
  });

  it("closed before a repeated evaluator message: the repeat is silent and recorded; one closure event", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    const first = await r.say(id, "tomorrow evening please");
    expect(first.body.messages).toHaveLength(1);
    closeByRto(r, n.awb);
    expect(await r.say(id, "tomorrow evening please")).toEqual({ status: 200, body: { messages: [] } });
    expect(await r.say(id, "tomorrow evening please")).toEqual({ status: 200, body: { messages: [] } });
    const msgs = await repo().listMessages(r.tenant, id);
    expect(msgs.filter((m) => m.direction === "inbound")).toHaveLength(3);
    expect(msgs.filter((m) => m.direction === "outbound")).toHaveLength(2); // opener + the readback before closure
    expect(await count(r, id, "conversation_closed")).toBe(1);
    expect(await count(r, id, "message_inbound")).toBe(3);
    expect(r.api.writes()).toHaveLength(0);
  });

  it("NDR and shipment disagree (closed NDR, shipment still a plain NDR): escalated to Ops, silent, no guess", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    r.api.ndrs.get(n.awb)!.status = "closed"; // shipment untouched: still NDR, no booking
    const providerCalls = r.spy.requests.length;
    expect(await r.say(id, "tomorrow evening please")).toEqual({ status: 200, body: { messages: [] } });
    expect(r.spy.requests.length).toBe(providerCalls);
    expect(await conv(r, id)).toMatchObject({ state: "needs_ops_review", eligibility_code: "NDR_SHIPMENT_CONFLICT" });
    expect(await caseRow(r, id)).toMatchObject({ status: "needs_ops_review", eligibility: "needs_ops_review", eligibility_code: "NDR_SHIPMENT_CONFLICT" });
    expect(await count(r, id, "escalated_to_ops")).toBe(1);
    expect(await count(r, id, "conversation_closed")).toBe(0);
    await expectInboundRecordedSilently(r, id, "tomorrow evening please");
    expect(r.api.writes()).toHaveLength(0);
  });

  it("NDR no longer returned by the TMS: status unknown -> Ops (not 'closed')", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    r.api.ndrs.delete(n.awb);
    expect((await r.say(id, "tomorrow evening please")).body.messages).toEqual([]);
    expect(await conv(r, id)).toMatchObject({ state: "needs_ops_review", eligibility_code: "NDR_STATUS_UNKNOWN" });
  });
});

describe("eligibility cannot be established (TMS unavailable): unknown is not closed", () => {
  async function expectUntouched(r: Rig, id: string, before: Awaited<ReturnType<typeof conv>>, providerCalls: number) {
    expect(r.spy.requests.length).toBe(providerCalls); // no AI provider
    expect(r.api.writes()).toHaveLength(0); // no action
    expect(await conv(r, id)).toEqual(before); // state, version, reminder unchanged: nothing persisted
    expect((await repo().listMessages(r.tenant, id)).map((m) => m.direction)).toEqual(["outbound"]);
    expect(await jobs(r, id)).toEqual([{ kind: "reminder", status: "scheduled" }]);
    expect(await caseRow(r, id)).toMatchObject({ status: "in_progress", eligibility: "eligible" });
    expect(await count(r, id, "conversation_closed")).toBe(0);
    expect(await count(r, id, "escalated_to_ops")).toBe(0);
  }
  const sayRaw = async (r: Rig, id: string, text: string) => {
    const res = await r.app.request(`/api/eval/conversations/${id}/messages`, post({ text }), r.e);
    return { status: res.status, retryAfter: res.headers.get("retry-after"), body: (await res.json()) as { error?: { code: string } } };
  };

  it("TMS 500 on the NDR lookup during verification: 503 TMS_UNAVAILABLE + Retry-After; the case stays open and recovers", async () => {
    const r = rig();
    const { id } = await opened(r);
    const before = await conv(r, id);
    const providerCalls = r.spy.requests.length;
    r.api.lookupFailures = 100;
    const res = await sayRaw(r, id, "tomorrow evening please");
    expect(res.status).toBe(503);
    expect(res.body.error?.code).toBe("TMS_UNAVAILABLE");
    expect(res.retryAfter).not.toBeNull();
    await expectUntouched(r, id, before, providerCalls);
    expect(r.logs.join("\n")).toContain("turn_eligibility_unknown");
    // The TMS recovers: the resent message is processed normally (not permanently closed).
    r.api.lookupFailures = 0;
    const again = await r.say(id, "tomorrow evening please");
    expect(again.status).toBe(200);
    expect(again.body.messages[0]!.text).toMatch(/evening/);
  });

  it("TMS 500 on the shipment read during verification: same, never treated as closed", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    r.api.ndrs.get(n.awb)!.status = "closed"; // even a closed NDR is not acted on without the shipment evidence
    const before = await conv(r, id);
    const providerCalls = r.spy.requests.length;
    r.api.tms.injectReadFault("read_error", "read_error", "read_error", "read_error", "read_error", "read_error", "read_error", "read_error");
    const res = await sayRaw(r, id, "tomorrow evening please");
    expect(res.status).toBe(503);
    expect(res.body.error?.code).toBe("TMS_UNAVAILABLE");
    await expectUntouched(r, id, before, providerCalls);
  });

  it("TMS timeout during verification: 503 TMS_UNAVAILABLE, nothing persisted, recovers when the TMS answers", async () => {
    const r = rig();
    const { id } = await opened(r);
    const before = await conv(r, id);
    const providerCalls = r.spy.requests.length;
    let timingOut = true;
    const deps: ServiceDeps = {
      ...r.deps,
      fetch: async (input, init) => {
        if (timingOut && (init?.method ?? "GET") === "GET") throw new DOMException("The operation timed out.", "TimeoutError");
        return r.api.fetch(input, init);
      },
    };
    const out = await handleMessage(r.e, deps, r.tenant, id, "tomorrow evening please");
    expect(out).toEqual({ kind: "error", status: 503, code: "TMS_UNAVAILABLE", retryAfterSeconds: 30 });
    await expectUntouched(r, id, before, providerCalls);
    timingOut = false;
    const again = await handleMessage(r.e, deps, r.tenant, id, "tomorrow evening please");
    expect(again).toMatchObject({ kind: "ok" });
    expect((again as { messages: string[] }).messages[0]).toMatch(/evening/);
  });
});

describe("STOP is honoured whatever the shipment eligibility", () => {
  /** This conversation's opt-outs (the suite tenant is shared): its shipment or its contact. */
  const optOuts = async (r: Rig, id: string) =>
    (
      await env.DB.prepare(
        "SELECT o.scope, o.shipment_id, o.contact_hmac FROM customer_opt_outs o JOIN conversations c ON c.tenant_id = o.tenant_id AND c.id = ? WHERE o.tenant_id = ? AND (o.shipment_id = c.shipment_id OR (o.scope = 'contact' AND o.contact_hmac = c.contact_hmac))",
      )
        .bind(id, r.tenant)
        .all<{ scope: string; shipment_id: string | null; contact_hmac: string | null }>()
    ).results;
  const optOutWrites = (r: Rig) => r.api.writes().filter((w) => w.actionType === "opt_out");
  const outbound = async (r: Rig, id: string) => (await repo().listMessages(r.tenant, id)).filter((m) => m.direction === "outbound").length;

  // Owner decision B of 2026-12-27: a STOP in a closed or finished chat is confirmed once and makes no TMS call.
  const CONFIRMATION = expect.stringMatching(/unsubscribed/i);
  it("STOP on a closed case (evaluator: per-shipment scope): opt-out recorded, confirmed once, no TMS write, case stays closed", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    closeByRto(r, n.awb);
    const providerCalls = r.spy.requests.length;
    expect((await r.say(id, "  stop ")).body.messages).toEqual([expect.objectContaining({ text: CONFIRMATION })]); // trimmed, case-insensitive
    expect((await r.say(id, "STOP")).body.messages).toEqual([]);
    expect(r.spy.requests.length).toBe(providerCalls);
    expect(r.api.writes()).toHaveLength(0);
    expect(await optOuts(r, id)).toEqual([expect.objectContaining({ scope: "shipment" })]);
    expect(await conv(r, id)).toMatchObject({ state: "ineligible", eligibility_code: "NDR_CLOSED" });
    expect(await count(r, id, "opt_out_recorded")).toBe(1);
    expect(await count(r, id, "action_verified")).toBe(0);
    expect(await count(r, id, "conversation_closed")).toBe(1);
    expect(await outbound(r, id)).toBe(2); // opener, the one confirmation
    expect((await repo().listMessages(r.tenant, id)).filter((m) => m.direction === "inbound").map((m) => m.text)).toEqual(["  stop ", "STOP"]);
  });

  it("STOP after the conversation was already silenced as closed (production scope: tenant + brand + contact HMAC)", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    closeByRto(r, n.awb);
    expect((await r.say(id, "where is my parcel")).body.messages).toEqual([]); // now ineligible
    const prod = { ...r.e, EVAL_API_ENABLED: "false" } as typeof r.e;
    expect(await handleMessage(prod, r.deps, r.tenant, id, "STOP")).toEqual({ kind: "ok", messages: [CONFIRMATION] });
    expect(await handleMessage(prod, r.deps, r.tenant, id, "STOP")).toEqual({ kind: "ok", messages: [] });
    const rows = await optOuts(r, id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ scope: "contact", shipment_id: null });
    expect(rows[0]!.contact_hmac).toMatch(/^[0-9a-f]{64}$/);
    expect(r.api.writes()).toHaveLength(0);
    expect(await conv(r, id)).toMatchObject({ state: "ineligible" });
    expect(await count(r, id, "opt_out_recorded")).toBe(1);
  });

  it("STOP on an already-finished conversation (verified booking): recorded and confirmed once, no TMS write, outcome kept", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    await r.say(id, "tomorrow evening please");
    expect((await r.say(id, "Yes, correct")).body.messages[0]!.text).toMatch(/^Done/);
    const providerCalls = r.spy.requests.length;
    expect((await r.say(id, "STOP")).body.messages).toEqual([expect.objectContaining({ text: CONFIRMATION })]);
    expect(await r.say(id, "STOP")).toEqual({ status: 200, body: { messages: [] } });
    expect(r.spy.requests.length).toBe(providerCalls);
    expect(r.api.writes().map((w) => w.actionType)).toEqual(["reattempt"]);
    expect(await optOuts(r, id)).toHaveLength(1);
    expect(await conv(r, id)).toMatchObject({ state: "verified_closed" });
    expect(await caseRow(r, id)).toMatchObject({ status: "resolved" });
    expect(await count(r, id, "opt_out_recorded")).toBe(1);
    expect(await outbound(r, id)).toBe(4); // opener, readback, Done, the one confirmation
    // The handoff text is never sent for STOP; a later ordinary message follows the closed-case rule.
    expect(r.api.ndrs.get(n.awb)!.status).toBe("closed");
  });

  it("duplicate STOP: one suppression, one TMS opt-out, one timeline record, one confirmation", async () => {
    const r = rig();
    const { id } = await opened(r);
    const first = await r.say(id, "STOP");
    expect(first.body.messages).toHaveLength(1); // the existing in-progress confirmation (engine path)
    expect(await r.say(id, "STOP")).toEqual({ status: 200, body: { messages: [] } });
    expect(await r.say(id, "stop")).toEqual({ status: 200, body: { messages: [] } });
    expect(optOutWrites(r)).toHaveLength(1);
    expect(await optOuts(r, id)).toHaveLength(1);
    expect(await count(r, id, "opt_out_recorded")).toBe(1);
    expect(await count(r, id, "action_verified")).toBe(1);
    expect(await count(r, id, "conversation_closed")).toBe(1);
    expect(await count(r, id, "message_inbound")).toBe(3);
    expect(await conv(r, id)).toMatchObject({ state: "opted_out" });
    expect(await outbound(r, id)).toBe(2);
  });

  it("retry after a TMS opt-out rejection: the next STOP writes it; no second confirmation", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    let reject = true;
    const deps: ServiceDeps = {
      ...r.deps,
      fetch: async (input, init) => {
        if (reject && (init?.method ?? "GET") === "POST" && /\/opt-out$/.test(new URL(String(input)).pathname)) {
          reject = false;
          return new Response(JSON.stringify({ error: { code: "CONFLICT", message: "x" } }), { status: 409, headers: { "content-type": "application/json" } });
        }
        return r.api.fetch(input, init);
      },
    };
    const first = await handleMessage(r.e, deps, r.tenant, id, "STOP");
    expect((first as { messages: string[] }).messages).toHaveLength(1); // local suppression holds; confirmed once
    expect(optOutWrites(r)).toHaveLength(0);
    expect(await count(r, id, "action_failed")).toBe(1);
    expect(await r.say(id, "STOP")).toEqual({ status: 200, body: { messages: [] } });
    expect(optOutWrites(r)).toHaveLength(1);
    expect(r.api.tms.shipments.get(n.awb)!.opted_out).toBe(true);
    expect(await count(r, id, "action_verified")).toBe(1);
    expect(await count(r, id, "opt_out_recorded")).toBe(1);
    expect(await outbound(r, id)).toBe(2);
  });

  it("retry after the TMS was unavailable for STOP: suppressed locally at once, the TMS opt-out is written on the next STOP", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    let down = true;
    const deps: ServiceDeps = {
      ...r.deps,
      fetch: async (input, init) => {
        if (down) throw new DOMException("The operation timed out.", "TimeoutError");
        return r.api.fetch(input, init);
      },
    };
    expect(await handleMessage(r.e, deps, r.tenant, id, "STOP")).toEqual({ kind: "ok", messages: [expect.stringMatching(/unsubscribed/i)] }); // owner decision: confirmed once, outage or not
    expect(await optOuts(r, id)).toHaveLength(1);
    expect(r.api.writes()).toHaveLength(0);
    expect(await conv(r, id)).toMatchObject({ state: "opted_out", reminder_status: "cancelled" });
    expect(await jobs(r, id)).toEqual([{ kind: "reminder", status: "cancelled" }]);
    expect(r.spy.requests.length).toBe(0);
    down = false;
    expect(await handleMessage(r.e, deps, r.tenant, id, "STOP")).toEqual({ kind: "ok", messages: [] });
    expect(optOutWrites(r)).toHaveLength(1);
    expect(r.api.tms.shipments.get(n.awb)!.opted_out).toBe(true);
    expect(await count(r, id, "opt_out_recorded")).toBe(1);
    expect(await count(r, id, "action_verified")).toBe(1);
    expect(await outbound(r, id)).toBe(2); // the opener and the one confirmation
    // A reminder never fires for the opted-out conversation.
    r.clock.set(WED_10_IST + 120 * MIN);
    await fireTimer(r.e, r.deps, r.tenant, id);
    expect(await count(r, id, "reminder_sent")).toBe(0);
  });

  it("only the exact standalone STOP takes this path: 'stop it' on a closed case stays an ordinary silent message", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    closeByRto(r, n.awb);
    expect(await r.say(id, "stop it")).toEqual({ status: 200, body: { messages: [] } });
    expect(await optOuts(r, id)).toHaveLength(0);
    expect(r.api.writes()).toHaveLength(0);
  });
});
