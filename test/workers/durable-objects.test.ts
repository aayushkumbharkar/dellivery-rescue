/** Durable Object coordination: takeover racing an agent turn, idempotent timers, shared TMS budget. */
import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

describe("ConversationActor", () => {
  it("a takeover that lands during an agent turn invalidates that turn's reply", async () => {
    const stub = env.CONVERSATION_ACTOR.get(env.CONVERSATION_ACTOR.idFromName(`conv-${crypto.randomUUID()}`));
    const token = await stub.beginAgentTurn();
    expect(token).not.toBeNull();
    await stub.takeover("op-1");
    expect(await stub.canAgentSend(token!)).toBe(false);
    expect(await stub.beginAgentTurn()).toBeNull();
    expect(await stub.release("op-2")).toBe(false); // only the holder releases
    expect(await stub.release("op-1")).toBe(true);
    expect(await stub.canAgentSend(token!)).toBe(false); // stale epoch stays invalid
    const fresh = await stub.beginAgentTurn();
    expect(await stub.canAgentSend(fresh!)).toBe(true);
  });

  it("lock state survives a new stub for the same conversation", async () => {
    const name = `conv-${crypto.randomUUID()}`;
    await env.CONVERSATION_ACTOR.get(env.CONVERSATION_ACTOR.idFromName(name)).takeover("op-9");
    const again = env.CONVERSATION_ACTOR.get(env.CONVERSATION_ACTOR.idFromName(name));
    expect((await again.lockState()).takeover?.operatorId).toBe("op-9");
  });

  it("a timer fires once; a duplicate alarm delivery is a no-op", async () => {
    const stub = env.CONVERSATION_ACTOR.get(env.CONVERSATION_ACTOR.idFromName(`conv-${crypto.randomUUID()}`));
    await stub.scheduleTimer("reminder", Date.now() + 60_000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const fired = await stub.timerState();
    expect(fired?.firedAt).not.toBeNull();
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    expect((await stub.timerState())?.firedAt).toBe(fired?.firedAt);
  });
});

describe("TmsKeyGate", () => {
  it("shares one budget per key and keeps interactive headroom", async () => {
    const gate = env.TMS_KEY_GATE.get(env.TMS_KEY_GATE.idFromName("f".repeat(64)));
    const t0 = 1_766_480_000_000;
    const bg = [];
    for (let i = 0; i < 18; i++) bg.push(await gate.reserve("background", t0));
    expect(bg.every((r) => r.waitMs === 0)).toBe(true);
    expect((await gate.reserve("background", t0)).waitMs).toBeGreaterThan(0); // background capped at limit - reserve
    expect((await gate.reserve("interactive", t0)).waitMs).toBe(0); // interactive still fits
  });
  it("a 429 pause applies to every caller of that key", async () => {
    const gate = env.TMS_KEY_GATE.get(env.TMS_KEY_GATE.idFromName("e".repeat(64)));
    const t0 = 1_766_480_000_000;
    await gate.pause(44, t0);
    expect((await gate.reserve("interactive", t0)).waitMs).toBe(44_000);
  });
});
