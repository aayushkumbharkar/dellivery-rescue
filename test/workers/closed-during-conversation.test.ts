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
    // A STOP on the closed case is recorded; no opt-out write (no further outreach can happen on it).
    expect(await r.say(id, "STOP")).toEqual({ status: 200, body: { messages: [] } });
    expect(r.api.writes()).toHaveLength(0);
    await expectInboundRecordedSilently(r, id, "STOP");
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

  it("closed while a customer message is being processed: the in-flight reply stands, the next message is gated, no write", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    // The NDR closes while the provider is working on the data turn (after the gate passed).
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
    expect(t1).toMatchObject({ kind: "ok" });
    expect((t1 as { messages: string[] }).messages[0]).toMatch(/evening/); // decided with the case open
    const providerCalls = r.spy.requests.length;
    const yes = await r.say(id, "Yes, correct");
    expect(yes).toEqual({ status: 200, body: { messages: [] } });
    expect(r.api.writes()).toHaveLength(0);
    expect(r.spy.requests.length).toBe(providerCalls);
    expect(await conv(r, id)).toMatchObject({ state: "ineligible", eligibility_code: "NDR_CLOSED" });
  });

  it("closed between the gate and the write of a confirmation: the executor's fresh read blocks the write; never 'Done'", async () => {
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
    expect(out).toMatchObject({ kind: "ok" });
    expect((out as { messages: string[] }).messages.some((m) => /^Done/.test(m))).toBe(false);
    expect(r.api.writes()).toHaveLength(0);
    // The next message sees the closure and is silent (even though the conversation already finished).
    expect((await r.say(id, "hello?")).body.messages).toEqual([]);
    expect(r.api.writes()).toHaveLength(0);
    expect(await conv(r, id)).toMatchObject({ eligibility_code: "NDR_CLOSED" });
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
