/**
 * Stage 3 review fix B: conversation turn lease consistency (local workerd + D1).
 *
 * The lease is a fenced D1 lease on the conversation row. A turn commits state transition,
 * inbound/outbound messages, timeline and reminder cancellation as ONE fenced D1 transaction.
 * These tests deliberately expire the lease before persistence, let a newer turn / a takeover /
 * a timer race the commit, and run concurrent turns, then check that D1 never holds a message
 * record without its state transition and that a newer owner is never overwritten.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/domain/time/ist";
import { fireTimer, handleMessage, takeoverConversation, TIMER_LEASE_MS, TURN_LEASE_MS, type ServiceDeps } from "../../src/worker/conversations/service";
import { ConversationRepository } from "../../src/worker/db/conversation-repo";
import { rig, WED_10_IST } from "./support/eval-rig";

const MIN = 60_000;
const repo = () => new ConversationRepository(env.DB, env.DATA_ENCRYPTION_KEY!);

async function opened(r: ReturnType<typeof rig>) {
  const n = r.api.addNdr(r.ndr());
  const s = await r.start(n.awb);
  expect(s.status).toBe(200);
  expect(s.body.messages).toHaveLength(1);
  return { n, id: s.body.conversation_id };
}

const row = (tenant: string, id: string) =>
  env.DB.prepare("SELECT state, version, last_inbound_at, reminder_count, reminder_status, lease_owner, lease_fence FROM conversations WHERE tenant_id = ? AND id = ?")
    .bind(tenant, id)
    .first<{ state: string; version: number; last_inbound_at: number | null; reminder_count: number; reminder_status: string; lease_owner: string | null; lease_fence: number }>();
const events = async (tenant: string, id: string) =>
  (await env.DB.prepare("SELECT event_type FROM shipment_timeline WHERE tenant_id = ? AND conversation_id = ? ORDER BY id").bind(tenant, id).all<{ event_type: string }>()).results.map((e) => e.event_type);
const seqs = async (tenant: string, id: string) =>
  (await env.DB.prepare("SELECT seq FROM messages WHERE tenant_id = ? AND conversation_id = ? ORDER BY seq").bind(tenant, id).all<{ seq: number }>()).results.map((m) => m.seq);

/** Every committed turn wrote exactly one inbound row and bumped the version once: no orphans. */
async function expectConsistent(tenant: string, id: string, committedTurns: number, extraVersionBumps = 0) {
  const msgs = await repo().listMessages(tenant, id);
  const s = await seqs(tenant, id);
  expect(s).toEqual(s.map((_, i) => i + 1)); // contiguous, unique
  expect(msgs.filter((m) => m.direction === "inbound")).toHaveLength(committedTurns);
  expect((await events(tenant, id)).filter((e) => e === "message_inbound")).toHaveLength(committedTurns);
  expect((await row(tenant, id))!.version).toBe(committedTurns + extraVersionBumps);
  const outboundEvents = (await events(tenant, id)).filter((e) => e === "message_outbound").length;
  expect(msgs.filter((m) => m.direction === "outbound")).toHaveLength(outboundEvents);
}

describe("fenced D1 turn lease", () => {
  it("a turn whose lease expired before persistence writes nothing and answers 409 TURN_SUPERSEDED", async () => {
    const r = rig();
    const { id } = await opened(r);
    const wall = new FakeClock(Date.now());
    const deps: ServiceDeps = {
      ...r.deps,
      wallClock: wall,
      beforeCommit: async () => wall.set(wall.now() + TURN_LEASE_MS + 1_000), // the turn overran its 180 s lease
    };
    const before = await row(r.tenant, id);
    const out = await handleMessage(r.e, deps, r.tenant, id, "tomorrow evening please");
    expect(out).toEqual({ kind: "error", status: 409, code: "TURN_SUPERSEDED" });

    const after = await row(r.tenant, id);
    expect(after).toMatchObject({ state: before!.state, version: before!.version, last_inbound_at: null, reminder_status: "scheduled", lease_owner: null });
    expect((await repo().listMessages(r.tenant, id)).map((m) => m.direction)).toEqual(["outbound"]); // the opener only
    expect(await events(r.tenant, id)).not.toContain("message_inbound");
    expect(await events(r.tenant, id)).not.toContain("intent_classified");
    expect(r.logs.join("\n")).toContain("turn_superseded");

    // The conversation is not wedged: the customer resends and the turn commits normally.
    const again = await r.say(id, "tomorrow evening please");
    expect(again.status).toBe(200);
    expect(again.body.messages[0]!.text).toMatch(/evening/);
    await expectConsistent(r.tenant, id, 1);
  });

  it("a newer turn that took over the expired lease is never overwritten by the stale owner", async () => {
    const r = rig();
    const { id } = await opened(r);
    const t0 = Date.now();
    const wallA = new FakeClock(t0);
    let newer: Awaited<ReturnType<typeof handleMessage>> | null = null;
    const depsA: ServiceDeps = {
      ...r.deps,
      wallClock: wallA,
      beforeCommit: async () => {
        // While A is still "working", its lease expires and B acquires, runs and commits.
        const depsB: ServiceDeps = { ...r.deps, wallClock: new FakeClock(t0 + TURN_LEASE_MS + 1_000) };
        newer = await handleMessage(r.e, depsB, r.tenant, id, "tomorrow morning please");
        wallA.set(t0 + TURN_LEASE_MS + 2_000);
      },
    };
    const stale = await handleMessage(r.e, depsA, r.tenant, id, "tomorrow evening please");
    expect(stale).toEqual({ kind: "error", status: 409, code: "TURN_SUPERSEDED" });
    expect(newer).toMatchObject({ kind: "ok" });

    const msgs = await repo().listMessages(r.tenant, id);
    expect(msgs.filter((m) => m.direction === "inbound").map((m) => m.text)).toEqual(["tomorrow morning please"]); // B's only
    expect(msgs.at(-1)!.text).toMatch(/morning/); // B's readback is the latest agent message
    // Nothing from A, whatever the opener says: the opener, then B's message and B's own reply, and no more.
    expect(msgs.map((m) => m.direction)).toEqual(["outbound", "inbound", "outbound"]);
    expect(msgs[2]!.text).toBe((newer as unknown as { messages: string[] }).messages[0]);
    expect(msgs.slice(1).some((m) => /evening/.test(m.text))).toBe(false);
    expect(await row(r.tenant, id)).toMatchObject({ state: "awaiting_confirmation", version: 1, lease_owner: null });
    await expectConsistent(r.tenant, id, 1);

    // B's state is intact: confirming executes B's (morning) proposal, once.
    const yes = await r.say(id, "Yes, correct");
    expect(yes.status).toBe(200);
    expect(yes.body.messages[0]!.text).toMatch(/^Done/);
    expect(r.api.writes()).toHaveLength(1);
    const sh = await env.DB.prepare("SELECT s.next_attempt_slot AS slot FROM shipments s JOIN conversations c ON c.tenant_id = s.tenant_id AND c.shipment_id = s.id WHERE c.tenant_id = ? AND c.id = ?")
      .bind(r.tenant, id)
      .first<{ slot: string }>();
    expect(sh!.slot).toBe("morning"); // the verified write carried B's slot
  });

  it("a takeover during an in-flight turn fences it off: the stale turn persists nothing", async () => {
    const r = rig();
    const { id } = await opened(r);
    await env.DB.prepare("INSERT OR IGNORE INTO users (id, tenant_id, email_hmac, display_name, role, created_at) VALUES ('usr_lease_1', ?, ?, 'Ops', 'ops_agent', ?)").bind(r.tenant, "d".repeat(64), WED_10_IST).run();
    const deps: ServiceDeps = {
      ...r.deps,
      beforeCommit: async () => {
        expect(await takeoverConversation(r.e, r.deps, r.tenant, id, "usr_lease_1")).toBe(true);
      },
    };
    const out = await handleMessage(r.e, deps, r.tenant, id, "tomorrow evening please");
    expect(out).toEqual({ kind: "error", status: 409, code: "TURN_SUPERSEDED" });
    expect(await row(r.tenant, id)).toMatchObject({ state: "human_takeover", version: 1, last_inbound_at: null });
    expect((await repo().listMessages(r.tenant, id)).map((m) => m.direction)).toEqual(["outbound"]);
    const ev = await events(r.tenant, id);
    expect(ev).toContain("takeover_started");
    expect(ev).not.toContain("message_inbound");

    // The resent message is recorded under the takeover, with no agent reply.
    const resent = await r.say(id, "tomorrow evening please");
    expect(resent).toMatchObject({ status: 200, body: { messages: [] } });
    expect(await row(r.tenant, id)).toMatchObject({ state: "human_takeover", version: 2 });
    await expectConsistent(r.tenant, id, 1, 1);
  });

  it("concurrent turns are serialized by the D1 lease: messages always match committed state transitions", async () => {
    const r = rig();
    const { id } = await opened(r);
    const texts = ["tomorrow evening please", "tomorrow morning please", "what is this about?", "tomorrow afternoon", "ok"];
    const results = await Promise.all(texts.map((t) => r.say(id, t)));
    // A reply costs up to 4 TMS reads (final pre-reply check) against 20/min per key, so this burst can be
    // rate limited: such a turn answers 503 TMS_RATE_LIMITED and commits nothing (checked below).
    for (const x of results) expect([200, 409, "503:TMS_RATE_LIMITED"]).toContain(x.status === 503 ? `503:${x.body.error?.code}` : x.status);
    const committed = results.filter((x) => x.status === 200).length;
    expect(committed).toBeGreaterThanOrEqual(1);
    await expectConsistent(r.tenant, id, committed);
    expect((await row(r.tenant, id))!.lease_owner).toBeNull();
    // Each 200 response's agent texts are exactly the outbound rows that turn committed.
    const outbound = (await repo().listMessages(r.tenant, id)).filter((m) => m.direction === "outbound").map((m) => m.text);
    expect(outbound.slice(1).sort()).toEqual(results.filter((x) => x.status === 200).flatMap((x) => x.body.messages.map((m) => m.text)).sort());
  });

  it("a confirmation whose verified TMS write lands but whose commit is refused never causes a second write on resend", async () => {
    const r = rig();
    const { id } = await opened(r);
    expect((await r.say(id, "tomorrow evening please")).status).toBe(200);
    const wall = new FakeClock(Date.now());
    const deps: ServiceDeps = { ...r.deps, wallClock: wall, beforeCommit: async () => wall.set(wall.now() + TURN_LEASE_MS + 1_000) };
    expect(await handleMessage(r.e, deps, r.tenant, id, "Yes, correct")).toEqual({ kind: "error", status: 409, code: "TURN_SUPERSEDED" });
    expect(r.api.writes()).toHaveLength(1); // the ActionExecutor's verified write (ledger-recorded) is not rolled back
    expect((await row(r.tenant, id))!.state).toBe("awaiting_confirmation"); // conversation state untouched
    await expectConsistent(r.tenant, id, 1);

    const resend = await r.say(id, "Yes, correct");
    expect(resend.status).toBe(200);
    expect(r.api.writes()).toHaveLength(1); // no duplicate booking
    // Fail-safe outcome (documented limitation): the booking closed the NDR on the TMS, so the
    // pre-turn eligibility gate confirms closure and the conversation goes silent; never a
    // second write and never an unverified "Done" from the stale turn.
    expect(resend.body.messages).toEqual([]);
    expect(await row(r.tenant, id)).toMatchObject({ state: "ineligible" });
    await expectConsistent(r.tenant, id, 2);
    expect(r.logs.join("\n")).toContain("turn_not_committed");
  });

  it("a second owner cannot acquire a live lease; an expired one is taken with a higher fence", async () => {
    const r = rig();
    const { id } = await opened(r);
    const t0 = Date.now();
    const a = await repo().acquireLease(r.tenant, id, "owner_a", t0, TURN_LEASE_MS);
    expect(a).not.toBeNull();
    expect(await repo().acquireLease(r.tenant, id, "owner_b", t0 + TURN_LEASE_MS - 1, TURN_LEASE_MS)).toBeNull();
    const b = await repo().acquireLease(r.tenant, id, "owner_b", t0 + TURN_LEASE_MS, TURN_LEASE_MS);
    expect(b!.fence).toBe(a!.fence + 1);
    await repo().releaseLease(a!); // a stale release must not free B's lease
    expect((await row(r.tenant, id))!.lease_owner).toBe("owner_b");
    await repo().releaseLease(b!);
    expect((await row(r.tenant, id))!.lease_owner).toBeNull();
  });
});

describe("fenced D1 lease: timers", () => {
  it("a timer cannot run while a turn holds the lease (busy, nothing written)", async () => {
    const r = rig();
    const { id } = await opened(r);
    const held = await repo().acquireLease(r.tenant, id, "turn_held", Date.now(), TURN_LEASE_MS);
    r.clock.set(WED_10_IST + 120 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toEqual({ kind: "busy" });
    expect((await repo().listMessages(r.tenant, id))).toHaveLength(1);
    await repo().releaseLease(held!);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toMatchObject({ kind: "wait", timerKind: "escalation" });
    expect((await repo().listMessages(r.tenant, id))).toHaveLength(2);
  });

  it("a reminder whose lease expired while a customer replied is fenced off: no reminder, no claim", async () => {
    const r = rig();
    const { id } = await opened(r);
    const t0 = Date.now();
    const wallT = new FakeClock(t0);
    r.clock.set(WED_10_IST + 120 * MIN);
    const timerDeps: ServiceDeps = {
      ...r.deps,
      wallClock: wallT,
      beforeCommit: async () => {
        // The timer stalled past its 60 s lease; the customer's reply takes the lease and commits.
        const reply = await handleMessage(r.e, { ...r.deps, wallClock: new FakeClock(t0 + TIMER_LEASE_MS + 1_000) }, r.tenant, id, "tomorrow evening please");
        expect(reply).toMatchObject({ kind: "ok" });
        wallT.set(t0 + TIMER_LEASE_MS + 2_000);
      },
    };
    expect(await fireTimer(r.e, timerDeps, r.tenant, id)).toEqual({ kind: "busy" });
    expect(await row(r.tenant, id)).toMatchObject({ reminder_count: 0, reminder_status: "cancelled", version: 1 });
    expect(await events(r.tenant, id)).not.toContain("reminder_sent");
    await expectConsistent(r.tenant, id, 1);
    // The retry sees the reply and does nothing.
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toEqual({ kind: "done", result: "NOT_NEEDED" });
    expect((await repo().listMessages(r.tenant, id)).filter((m) => m.direction === "outbound")).toHaveLength(2); // opener + readback
  });
});
