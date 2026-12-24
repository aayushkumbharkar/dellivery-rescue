/** Durable Object coordination: takeover racing an agent turn, idempotent timers, shared TMS budget. */
import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { keyGateStub, DurableRateGate } from "../../src/worker/tms/durable-rate-gate";
import { RateGateDeferred } from "../../src/tms/rate-gate";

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

describe("TmsKeyGate (Stage 2: 20/min/key)", () => {
  const t0 = 1_766_480_000_000;
  const fresh = () => env.TMS_KEY_GATE.get(env.TMS_KEY_GATE.idFromName(`test:${crypto.randomUUID()}`));

  it("background is capped at limit - interactiveReserve; interactive still fits", async () => {
    const gate = fresh();
    const bg = [];
    for (let i = 0; i < 15; i++) bg.push(await gate.reserve("background", t0));
    expect(bg.every((r) => r.waitMs === 0 && r.granted)).toBe(true);
    expect((await gate.reserve("background", t0)).waitMs).toBeGreaterThan(0);
    expect((await gate.reserve("interactive", t0)).waitMs).toBe(0);
  });

  it("parallel reservations from many callers never exceed 20 in any 60 s window", async () => {
    const gate = fresh();
    const rs = await Promise.all(Array.from({ length: 70 }, (_, i) => gate.reserve(i % 3 === 0 ? "interactive" : "background", t0 + i * 10)));
    const ts = rs.map((r) => r.at).sort((a, b) => a - b);
    let max = 0;
    for (let i = 0, j = 0; i < ts.length; i++) {
      while (ts[i]! - ts[j]! >= 60_000) j++;
      max = Math.max(max, i - j + 1);
    }
    expect(max).toBeLessThanOrEqual(20);
    expect(new Set(rs.filter((r) => r.waitMs === 0).map((r) => r.at)).size).toBeLessThanOrEqual(20);
  });

  it("a 429 pause applies to every caller of that key", async () => {
    const gate = fresh();
    await gate.pause(44, t0);
    expect((await gate.reserve("interactive", t0)).waitMs).toBe(44_000);
    expect((await gate.reserve("background", t0 + 1_000)).waitMs).toBe(43_000);
  });

  it("maxWaitMs: a slot too far away is not booked", async () => {
    const gate = fresh();
    await gate.pause(30, t0);
    const r = await gate.reserve("background", t0, 5_000);
    expect(r.granted).toBe(false);
    const s = await gate.getStats();
    expect(s.deferred.background).toBe(1);
    expect(s.granted.background).toBe(0);
  });

  it("state and stats persist for the same key, and stats hold counters only", async () => {
    const name = `test:${crypto.randomUUID()}`;
    const a = env.TMS_KEY_GATE.get(env.TMS_KEY_GATE.idFromName(name));
    let zeroWait = 0;
    for (let i = 0; i < 20; i++) if ((await a.reserve("interactive", t0)).waitMs === 0) zeroWait++;
    expect(zeroWait).toBe(18); // 2 slots per window are the background floor
    const b = env.TMS_KEY_GATE.get(env.TMS_KEY_GATE.idFromName(name));
    // Budget remembered by a new stub: only the 2 background-floor slots remain in this window.
    expect((await b.reserve("background", t0)).waitMs).toBe(0);
    expect((await b.reserve("background", t0)).waitMs).toBe(0);
    expect((await b.reserve("background", t0)).waitMs).toBeGreaterThan(0);
    const s = await b.getStats();
    expect(s.limit).toBe(20);
    expect(s.granted.interactive).toBe(20);
    expect(s.maxWaitMs).toBe(60_000);
    expect(Object.keys(s).sort()).toEqual(["deferred", "granted", "limit", "maxWaitMs", "pausedUntil", "pauses", "since", "lastPauseSeconds", "totalWaitMs"].sort());
  });
});

describe("DurableRateGate", () => {
  const FAKE_TMS_KEY = "sk_test_FAKE_durable_gate_key";

  it("addresses the DO by the keyed fingerprint (never the raw key) and shares it across clients", async () => {
    const a = await keyGateStub(env.TMS_KEY_GATE, env.IDENTITY_HMAC_KEY!, FAKE_TMS_KEY);
    const b = await keyGateStub(env.TMS_KEY_GATE, env.IDENTITY_HMAC_KEY!, FAKE_TMS_KEY);
    const other = await keyGateStub(env.TMS_KEY_GATE, env.IDENTITY_HMAC_KEY!, `${FAKE_TMS_KEY}-2`);
    expect(a.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(a.fingerprint).not.toContain(FAKE_TMS_KEY);
    expect(a.stub.id.equals(b.stub.id)).toBe(true);
    expect(a.stub.id.equals(other.stub.id)).toBe(false);
  });

  it("sleeps for the reserved wait; defers (books nothing) beyond maxWaitMs", async () => {
    const { stub } = await keyGateStub(env.TMS_KEY_GATE, env.IDENTITY_HMAC_KEY!, `${FAKE_TMS_KEY}-${crypto.randomUUID()}`);
    const slept: number[] = [];
    const gate = new DurableRateGate(stub, { sleep: async (ms) => void slept.push(ms), maxWaitMs: 10_000 });
    await gate.acquire("interactive");
    expect(slept).toEqual([]);
    await gate.pause(30);
    await expect(gate.acquire("background")).rejects.toBeInstanceOf(RateGateDeferred);
    const s = await stub.getStats();
    expect(s.pauses).toBe(1);
    expect(s.granted.interactive).toBe(1);
    expect(s.deferred.background).toBe(1);
  });
});
