import { describe, expect, it } from "vitest";
import { SlotLimiter } from "../../src/domain/ratelimit/slot-limiter";
import { TurnLock } from "../../src/domain/conversation/turn-lock";
import { decideReminderTimer, type ReminderState } from "../../src/domain/scheduler/reminder";
import { DEFAULT_BRAND_CONFIG } from "../../src/shared/contracts/brand";

describe("SlotLimiter: shared per-key budget with reserve-and-return", () => {
  it("never schedules more than `limit` requests in any rolling 60 s window", () => {
    const lim = new SlotLimiter({ limit: 24, windowMs: 60_000, interactiveReserve: 6 });
    const times: number[] = [];
    let now = 0;
    for (let i = 0; i < 200; i++) {
      const r = lim.reserve(now, i % 3 === 0 ? "interactive" : "background");
      times.push(r.at);
      now += 50; // bursty callers
    }
    times.sort((a, b) => a - b);
    for (let i = 0; i < times.length; i++) {
      const inWindow = times.filter((t) => t > times[i]! - 60_000 && t <= times[i]!).length;
      expect(inWindow).toBeLessThanOrEqual(24);
    }
  });

  it("returns a wait time instead of blocking (Durable Object stays cheap)", () => {
    const lim = new SlotLimiter({ limit: 2, windowMs: 60_000, interactiveReserve: 0 });
    expect(lim.reserve(1000, "interactive")).toEqual({ at: 1000, waitMs: 0, granted: true });
    expect(lim.reserve(1000, "interactive")).toEqual({ at: 1000, waitMs: 0, granted: true });
    expect(lim.reserve(1000, "interactive")).toEqual({ at: 61_000, waitMs: 60_000, granted: true });
  });

  it("background traffic cannot consume the interactive reserve", () => {
    const lim = new SlotLimiter({ limit: 4, windowMs: 60_000, interactiveReserve: 2 });
    expect(lim.reserve(0, "background").waitMs).toBe(0);
    expect(lim.reserve(0, "background").waitMs).toBe(0);
    expect(lim.reserve(0, "background").waitMs).toBeGreaterThan(0); // reserve kept for customers
    expect(lim.reserve(0, "interactive").waitMs).toBe(0);
  });

  it("honours Retry-After: no slot before the pause ends (integer seconds observed live)", () => {
    const lim = new SlotLimiter({ limit: 24, windowMs: 60_000, interactiveReserve: 6 });
    lim.pauseUntil(5000 + 44_000);
    expect(lim.reserve(5000, "interactive").at).toBe(49_000);
  });

  const STAGE2 = { limit: 20, windowMs: 60_000, interactiveReserve: 5, backgroundFloor: 2 };
  const maxInAnyWindow = (ts: number[]) => {
    const s = [...ts].sort((a, b) => a - b);
    let max = 0;
    for (let i = 0, j = 0; i < s.length; i++) {
      while (s[i]! - s[j]! >= 60_000) j++;
      max = Math.max(max, i - j + 1);
    }
    return max;
  };
  // Explicit per-test timeout for the two CPU-heavy property checks: ~3 s alone,
  // over the 5 s default when the unit and workers projects run in parallel (WSL).
  const PROPERTY_CHECK_TIMEOUT_MS = 30_000;

  it("Stage 2 config: 20/min holds for random mixed-priority bursts (property check)", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let run = 0; run < 20; run++) {
      const lim = new SlotLimiter(STAGE2);
      const ts: number[] = [];
      let now = 0;
      for (let i = 0; i < 300; i++) {
        now += Math.floor(rnd() * 2000);
        ts.push(lim.reserve(now, rnd() < 0.5 ? "interactive" : "background").at);
      }
      expect(maxInAnyWindow(ts)).toBeLessThanOrEqual(20);
    }
  }, PROPERTY_CHECK_TIMEOUT_MS);

  it("property: per-priority caps also hold in every window, and grants are never earlier than now", () => {
    let seed = 99;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let run = 0; run < 20; run++) {
      const lim = new SlotLimiter(STAGE2);
      const inter: number[] = [];
      const bg: number[] = [];
      let now = 0;
      for (let i = 0; i < 300; i++) {
        now += Math.floor(rnd() * 1500);
        const p = rnd() < 0.4 ? "interactive" : "background";
        const r = lim.reserve(now, p);
        expect(r.at).toBeGreaterThanOrEqual(now);
        (p === "interactive" ? inter : bg).push(r.at);
      }
      expect(maxInAnyWindow([...inter, ...bg])).toBeLessThanOrEqual(20);
      expect(maxInAnyWindow(inter)).toBeLessThanOrEqual(18);
      expect(maxInAnyWindow(bg)).toBeLessThanOrEqual(15);
    }
  }, PROPERTY_CHECK_TIMEOUT_MS);

  it("regression: background slots booked in future windows do not block an interactive slot now", () => {
    const lim = new SlotLimiter(STAGE2);
    for (let i = 0; i < 40; i++) lim.reserve(0, "background"); // 15 now, 15 at +60 s, 10 at +120 s
    expect(lim.reserve(1, "interactive").waitMs).toBe(0);
  });

  it("interactive traffic cannot starve background: polling keeps its floor", () => {
    const lim = new SlotLimiter(STAGE2);
    const inter = Array.from({ length: 30 }, () => lim.reserve(0, "interactive"));
    expect(inter.filter((r) => r.waitMs === 0)).toHaveLength(18);
    expect(lim.reserve(0, "background").waitMs).toBe(0);
    expect(lim.reserve(0, "background").waitMs).toBe(0);
  });

  it("background cannot starve customers: interactive keeps its reserve", () => {
    const lim = new SlotLimiter(STAGE2);
    const bg = Array.from({ length: 30 }, () => lim.reserve(0, "background"));
    expect(bg.filter((r) => r.waitMs === 0)).toHaveLength(15);
    for (let i = 0; i < 5; i++) expect(lim.reserve(0, "interactive").waitMs).toBe(0);
    expect(lim.reserve(0, "interactive").waitMs).toBeGreaterThan(0); // the hard total still holds
  });

  it("state round-trips for Durable Object persistence", () => {
    const a = new SlotLimiter({ limit: 3, windowMs: 60_000, interactiveReserve: 1 });
    a.reserve(0, "interactive");
    a.pauseUntil(10_000);
    const b = SlotLimiter.fromState({ limit: 3, windowMs: 60_000, interactiveReserve: 1 }, a.toState());
    expect(b.reserve(0, "interactive")).toEqual(a.reserve(0, "interactive"));
  });
});

describe("TurnLock: human takeover atomically pauses agent sends", () => {
  it("an agent turn that began before takeover cannot send after it", () => {
    const lock = new TurnLock();
    const token = lock.beginAgentTurn();
    expect(token).not.toBeNull();
    lock.takeover("op_1", 100);
    expect(lock.canAgentSend(token!)).toBe(false);
  });
  it("no agent turn may begin during takeover; release hands control back with a new epoch", () => {
    const lock = new TurnLock();
    lock.takeover("op_1", 100);
    expect(lock.beginAgentTurn()).toBeNull();
    expect(lock.release("op_2", 200)).toBe(false); // only the holder releases
    expect(lock.release("op_1", 200)).toBe(true);
    const t = lock.beginAgentTurn();
    expect(t && lock.canAgentSend(t)).toBe(true);
  });
  it("a stale token from before takeover+release is still rejected", () => {
    const lock = new TurnLock();
    const stale = lock.beginAgentTurn()!;
    lock.takeover("op_1", 1);
    lock.release("op_1", 2);
    expect(lock.canAgentSend(stale)).toBe(false);
  });
});

describe("reminder policy: exactly one reminder, then Ops", () => {
  const cfg = { ...DEFAULT_BRAND_CONFIG, reminderDelayMinutes: 120, escalateAfterReminderMinutes: 120 };
  const base: ReminderState = { openedAt: 0, lastInboundAt: null, reminderSentAt: null, escalatedAt: null, closed: false };
  const H = 3_600_000;

  it("sends one reminder after the delay, then escalates, then does nothing", () => {
    expect(decideReminderTimer(base, 1 * H, cfg, false)).toEqual({ kind: "wait", dueAt: 2 * H });
    expect(decideReminderTimer(base, 2 * H, cfg, false)).toEqual({ kind: "send_reminder" });
    const afterReminder = { ...base, reminderSentAt: 2 * H };
    expect(decideReminderTimer(afterReminder, 3 * H, cfg, false)).toEqual({ kind: "wait", dueAt: 4 * H });
    expect(decideReminderTimer(afterReminder, 4 * H, cfg, false)).toEqual({ kind: "escalate" });
    const escalated = { ...afterReminder, escalatedAt: 4 * H };
    expect(decideReminderTimer(escalated, 10 * H, cfg, false)).toEqual({ kind: "none" });
  });
  it("a customer reply cancels the reminder path", () => {
    expect(decideReminderTimer({ ...base, lastInboundAt: 1 }, 5 * H, cfg, false)).toEqual({ kind: "none" });
  });
  it("opt-out racing the reminder: suppression wins at fire time", () => {
    expect(decideReminderTimer(base, 2 * H, cfg, true)).toEqual({ kind: "suppressed" });
  });
});
