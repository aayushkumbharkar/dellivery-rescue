/** M5.3 takeover / release safety and the Stage 6 gate's takeover race test. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { fireTimer, handleMessage, releaseConversation, takeoverConversation } from "../../src/worker/conversations/service";
import { WED_10_IST } from "./support/eval-rig";
import { consoleRig } from "./support/console-rig";

const MIN = 60_000;
type Rig = Awaited<ReturnType<typeof consoleRig>>;
const take = (r: Rig, id: string, op = r.operator) => op.call("POST", `/conversations/${id}/takeover`, {});
const release = (r: Rig, id: string, op = r.operator) => op.call("POST", `/conversations/${id}/release`, {});
const send = (r: Rig, id: string, text: string, requestId: string = crypto.randomUUID()) => r.operator.call("POST", `/conversations/${id}/messages`, { requestId, text });
const timeline = async (r: Rig, id: string) =>
  (await env.DB.prepare("SELECT event_type, actor FROM shipment_timeline WHERE tenant_id = ? AND conversation_id = ? ORDER BY id").bind(r.tenant, id).all<{ event_type: string; actor: string }>()).results;

describe("takeover and release guards", () => {
  async function expectRefused(r: Rig, id: string, code: string) {
    const before = await r.conv(id);
    const t = await take(r, id);
    expect([t.status, t.body.error?.code]).toEqual([409, code]);
    expect(await takeoverConversation(r.e, r.deps, r.tenant, id, r.operator.userId)).toBe(false);
    expect((await release(r, id)).status).toBe(409);
    expect(await releaseConversation(r.e, r.deps, r.tenant, id, r.operator.userId)).toBe(false);
    expect(await r.conv(id)).toEqual(before);
  }

  it("a closed (verified) conversation cannot be taken over or reopened", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await r.say(c.id, "tomorrow evening please");
    await r.say(c.id, "yes");
    expect((await r.conv(c.id))!.state).toBe("verified_closed");
    await expectRefused(r, c.id, "CONVERSATION_CLOSED");
  });

  it("an opted-out conversation cannot be taken over or reopened", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await r.say(c.id, "STOP");
    await expectRefused(r, c.id, "OPTED_OUT");
  });

  it("an RTO-verified conversation cannot be taken over or reopened", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await env.DB.batch([
      env.DB.prepare("UPDATE shipments SET rto_verified_at = ?, status = 'RTO_CONFIRMED' WHERE tenant_id = ? AND id = ?").bind(WED_10_IST, r.tenant, c.shipmentId),
      env.DB.prepare("UPDATE conversations SET state = 'escalated' WHERE tenant_id = ? AND id = ?").bind(r.tenant, c.id),
    ]);
    await expectRefused(r, c.id, "RTO_VERIFIED");
  });

  it("a suppression recorded elsewhere blocks takeover", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await env.DB.prepare(
      "INSERT INTO customer_opt_outs (id, tenant_id, brand_id, scope, shipment_id, source, created_at) SELECT ?, tenant_id, brand_id, 'shipment', id, 'operator', ? FROM shipments WHERE tenant_id = ? AND id = ?",
    ).bind(`opt_${c.id}`, WED_10_IST, r.tenant, c.shipmentId).run();
    await expectRefused(r, c.id, "OPTED_OUT");
  });

  it("release restores an escalated conversation to escalated, not to the agent", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await env.DB.prepare("UPDATE conversations SET state = 'escalated' WHERE tenant_id = ? AND id = ?").bind(r.tenant, c.id).run();
    expect((await take(r, c.id)).status).toBe(200);
    expect((await release(r, c.id)).status).toBe(200);
    expect((await r.conv(c.id))!.state).toBe("escalated");
  });

  it("STOP during takeover: nothing more can be sent, and release ends in opted_out", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await take(r, c.id);
    expect((await r.say(c.id, "STOP")).body.messages.map((m) => m.text)).toEqual([expect.stringMatching(/unsubscribed/i)]);
    const s = await send(r, c.id, "Are you sure?");
    expect([s.status, s.body.error.code]).toEqual([409, "OPTED_OUT"]);
    expect((await release(r, c.id)).status).toBe(200);
    expect((await r.conv(c.id))!.state).toBe("opted_out");
    expect((await r.messages(c.id)).filter((m) => m.sender === "operator")).toHaveLength(0);
  });

  it("automated replies and reminders stay suppressed during takeover; release resumes and is on the timeline", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    expect((await take(r, c.id)).status).toBe(200);
    expect((await take(r, c.id)).status).toBe(200); // same operator: idempotent
    r.clock.set(WED_10_IST + 300 * MIN);
    await fireTimer(r.e, r.deps, r.tenant, c.id);
    expect((await r.say(c.id, "tomorrow evening please")).body.messages).toEqual([]);
    expect((await r.messages(c.id)).filter((m) => m.direction === "outbound")).toHaveLength(1);
    r.clock.set(WED_10_IST);
    expect((await release(r, c.id)).status).toBe(200);
    expect((await r.conv(c.id))!.state).toBe("awaiting_reply");
    expect((await r.say(c.id, "tomorrow evening please")).body.messages).toHaveLength(1);
    const ev = (await timeline(r, c.id)).map((e) => e.event_type);
    expect(ev.filter((e) => e === "takeover_started")).toHaveLength(1);
    expect(ev.filter((e) => e === "takeover_released")).toHaveLength(1);
  });

  it("only the holder can send or release; a second operator cannot take over", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const other = await r.login("ops_agent");
    expect((await send(r, c.id, "hi")).body.error.code).toBe("NOT_TAKEN_OVER");
    await take(r, c.id);
    expect((await take(r, c.id, other)).body.error.code).toBe("HELD_BY_ANOTHER_OPERATOR");
    expect((await other.call("POST", `/conversations/${c.id}/messages`, { requestId: crypto.randomUUID(), text: "hi" })).body.error.code).toBe("NOT_TAKEN_OVER");
    expect((await release(r, c.id, other)).status).toBe(409);
  });

  it("an operator message is stored once per request id, on the timeline, and never with an offer promise", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await take(r, c.id);
    const requestId = crypto.randomUUID();
    const both = await Promise.all([send(r, c.id, "We will call you shortly.", requestId), send(r, c.id, "We will call you shortly.", requestId)]);
    expect(both.map((x) => x.status)).toEqual([200, 200]);
    expect(both[1]!.body).toEqual(both[0]!.body);
    expect((await send(r, c.id, "We will call you shortly.", requestId)).body).toEqual(both[0]!.body);
    expect((await send(r, c.id, "You will get a full refund")).body.error.code).toBe("FORBIDDEN_PROMISE");
    expect((await r.messages(c.id)).filter((m) => m.sender === "operator")).toHaveLength(1);
    expect((await timeline(r, c.id)).filter((e) => e.event_type === "message_outbound" && e.actor === "operator")).toHaveLength(1);
  });
});

describe("takeover race (Stage 6 gate)", () => {
  it("takeover during an in-flight turn: the turn commits nothing and sends nothing", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const before = await r.messages(c.id);
    let taken: Awaited<ReturnType<typeof take>> | undefined;
    const deps = { ...r.deps, beforeCommit: async () => void (taken = await take(r, c.id)) };
    const turn = await handleMessage(r.e, deps, r.tenant, c.id, "tomorrow evening please");
    expect(taken!.status).toBe(200);
    expect(turn).toMatchObject({ kind: "error", code: "TURN_SUPERSEDED" });
    expect(await r.messages(c.id)).toEqual(before);
    expect((await r.conv(c.id))!.state).toBe("human_takeover");
    expect((await timeline(r, c.id)).map((e) => e.event_type)).not.toContain("readback_sent");
  });

  it("takeover while a reminder is about to commit: the reminder is not sent", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    r.clock.set(WED_10_IST + 120 * MIN);
    const op = await r.login("ops_agent");
    const deps = { ...r.deps, beforeCommit: async () => void (await take(r, c.id, op)) };
    await fireTimer(r.e, deps, r.tenant, c.id);
    await fireTimer(r.e, r.deps, r.tenant, c.id);
    expect((await r.messages(c.id)).filter((m) => m.direction === "outbound")).toHaveLength(1);
    expect(await r.conv(c.id)).toMatchObject({ state: "human_takeover", reminder_count: 0 });
  });

  it("concurrent operators, customer turn and reminder: one operator wins, at most one automated actor, never a stale commit", async () => {
    for (let i = 0; i < 5; i++) {
      const r = await consoleRig();
      const c = await r.opened();
      const other = await r.login("ops_agent");
      r.clock.set(WED_10_IST + 120 * MIN);
      const ops = await Promise.all([r.login("ops_agent"), Promise.resolve(other)]);
      const [a, b, turn] = await Promise.all([take(r, c.id, ops[0]), take(r, c.id, ops[1]), handleMessage(r.e, r.deps, r.tenant, c.id, "tomorrow evening please"), fireTimer(r.e, r.deps, r.tenant, c.id)]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const conv = (await r.conv(c.id))!;
      expect(conv.state).toBe("human_takeover");
      expect(conv.takeover_operator_id).toBe(a.status === 200 ? ops[0].userId : ops[1].userId);
      const agentOut = (await r.messages(c.id)).filter((m) => m.sender === "agent").length;
      const reminded = Number(conv.reminder_count);
      const replied = turn.kind === "ok" ? turn.messages.length : 0;
      expect(agentOut).toBe(1 + reminded + replied); // every stored agent message is accounted for
      expect(reminded + replied).toBeLessThanOrEqual(1);
      const ev = (await timeline(r, c.id)).map((e) => e.event_type);
      expect(ev.filter((e) => e === "takeover_started")).toHaveLength(1);
      const after = ev.slice(ev.indexOf("takeover_started") + 1);
      expect(after).not.toContain("message_outbound");
    }
  });
});
