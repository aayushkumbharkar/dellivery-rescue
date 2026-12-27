/** The write path under delay and doubt: docs/reviews/recovery-review-followup-2026-12-27.md. */
import { beforeEach, describe, expect, it } from "vitest";
import { ACTION_LEASE_MS, ActionExecutor, outcomeEvent } from "../../src/domain/ledger/executor";
import { InMemoryActionLedger } from "../../src/domain/ledger/ledger";
import { SNAPSHOT_MAX_AGE_MS } from "../../src/domain/policy/action-guards";
import { FakeClock } from "../../src/domain/time/ist";
import type { WriteOutcome } from "../../src/tms/port";
import { FakeTms } from "../support/fake-tms";

const WED_10_IST = Date.parse("2026-12-23T10:00:00+05:30");
const base = { tenantId: "t1", shipmentId: "s1", awb: "AWB1", caseId: "c1", createdBy: "agent" as const };
const BODY = { date: "2026-12-24", slot: "afternoon", note: "Customer confirmed via chat" };
const booking = { ...base, actionType: "reattempt" as const, payload: BODY };
let clock: FakeClock;
let tms: FakeTms;
let ledger: InMemoryActionLedger;
let exec: ActionExecutor;
const sent = () => tms.requestLog.filter((x) => x.op === "write:reattempt").length;
const reads = () => tms.requestLog.filter((x) => x.op === "getShipment").length;
const row = (id?: string) => ledger.peek(id!)!;

beforeEach(() => {
  clock = new FakeClock(WED_10_IST);
  tms = new FakeTms(clock);
  tms.seed("AWB1");
  ledger = new InMemoryActionLedger();
  exec = new ActionExecutor(tms, ledger, clock);
});

/** Runs `change` right after write number `n` has been answered. */
function afterWrite(n: number, change: () => void) {
  const real = tms.write.bind(tms);
  let i = 0;
  tms.write = async (...a: Parameters<typeof real>) => {
    const w = await real(...a);
    if (++i === n) change();
    return w;
  };
}
/** Answers write number `n` with `w`; nothing is applied. */
function answer(n: number, w: WriteOutcome) {
  const real = tms.write.bind(tms);
  let i = 0;
  tms.write = async (type, awb, body, key, beforeSend) => {
    if (++i !== n) return real(type, awb, body, key, beforeSend);
    const refused = await beforeSend?.();
    if (refused) return { kind: "not_sent", code: refused };
    tms.requestLog.push({ op: `write:${type}`, awb, key });
    return w;
  };
}
const shipment = () => tms.shipments.get("AWB1")!;

describe("finding 1: the read after an uncertain write is a full check, not only 'did ours land'", () => {
  beforeEach(() => tms.injectWriteFault("timeout_before_apply"));

  it.each([
    ["an RTO", (): void => void (shipment().status = "RTO_CONFIRMED"), { outcome: "deferred", code: "RTO_TERMINAL" }, "unknown"],
    ["the TMS's own opt-out", (): void => void (shipment().opted_out = true), { outcome: "deferred", code: "OPTED_OUT" }, "unknown"],
    ["another booking", (): void => void Object.assign(shipment(), { status: "REATTEMPT_SCHEDULED", next_attempt: { date: "2026-12-25", slot: "morning" } }), { outcome: "needs_human_review", code: "BOOKING_CHANGE_REQUIRES_HUMAN" }, "needs_human_review"],
    ["a delivery", (): void => void (shipment().status = "DELIVERED" as never), { outcome: "needs_human_review", code: "STATUS_NOT_ACTIONABLE" }, "needs_human_review"],
  ] as const)("%s stops the retry, and the first attempt is not called cancelled", async (_n, change, result, status) => {
    afterWrite(1, change);
    const r = await exec.execute(booking);
    expect(r).toMatchObject(result);
    expect(row(r.actionId).status).toBe(status);
    expect(sent()).toBe(1);
  });
});

describe("finding 2: recovery passes the same guards as a new write", () => {
  const claimed = async (payload: Record<string, unknown> = BODY) =>
    (await ledger.create({ ...booking, payload, idempotencyKey: "dr1-k", payloadHash: "a".repeat(64), actionVersion: 1, leaseUntil: clock.now() + 1_000, now: clock.now() })).id;

  it("a booking someone else made is not overwritten: a person decides", async () => {
    const id = await claimed();
    await tms.write("reattempt", "AWB1", { ...BODY, date: "2026-12-25" }, "someone-else");
    clock.advance(5_000);
    const before = sent();
    expect(await exec.recover(id)).toMatchObject({ outcome: "needs_human_review", code: "BOOKING_CHANGE_REQUIRES_HUMAN" });
    expect(sent()).toBe(before);
    expect(shipment().next_attempt!.date).toBe("2026-12-25");
  });
  it("a date that has passed is never submitted", async () => {
    const id = await claimed({ ...BODY, date: "2026-12-23" });
    clock.set(Date.parse("2026-12-24T00:05:00+05:30"));
    expect(await exec.recover(id)).toMatchObject({ outcome: "blocked" });
    expect(row(id).status).toBe("cancelled");
    expect(sent()).toBe(0);
  });
  it("a delivered shipment is not written to", async () => {
    const id = await claimed();
    shipment().status = "DELIVERED" as never;
    clock.advance(5_000);
    expect(await exec.recover(id)).toMatchObject({ outcome: "needs_human_review", code: "STATUS_NOT_ACTIONABLE" });
    expect(sent()).toBe(0);
  });
  it("the caller can refuse it", async () => {
    const id = await claimed();
    clock.advance(5_000);
    exec = new ActionExecutor(tms, ledger, clock, async () => "CONVERSATION_MOVED_ON");
    expect(await exec.recover(id)).toMatchObject({ outcome: "blocked", code: "CONVERSATION_MOVED_ON" });
    expect(sent()).toBe(0);
  });
});

describe("finding 3: no final status while an earlier attempt may still land", () => {
  it.each([
    ["a long 429", { kind: "rate_limited", retryAfterSeconds: 300 }],
    ["a rejection", { kind: "rejected", status: 401, code: "UNAUTHORIZED" }],
  ] as const)("%s after an uncertain attempt: unresolved, and the booking slot stays taken", async (_n, w) => {
    tms.injectWriteFault("timeout_before_apply");
    answer(2, w);
    const r = await exec.execute(booking);
    expect(r).toMatchObject({ outcome: "deferred", unresolved: true });
    expect(row(r.actionId)).toMatchObject({ status: "unknown" });
    expect(row(r.actionId).leaseUntil).toBeGreaterThan(clock.now());
    expect(await exec.execute({ ...booking, payload: { ...BODY, date: "2026-12-25" } })).toMatchObject({ outcome: "blocked" });
    // The first attempt lands late; recovery finds it.
    await tms.write("reattempt", "AWB1", BODY, "late");
    clock.advance(301_000 + ACTION_LEASE_MS);
    expect(await exec.recover(r.actionId!)).toMatchObject({ outcome: "verified", reconciled: true });
  });
  it("a rejection because the first attempt did land is a success", async () => {
    tms.injectWriteFault("timeout_before_apply");
    answer(2, { kind: "rejected", status: 409, code: "CONFLICT" });
    afterWrite(2, () => void Object.assign(shipment(), { status: "REATTEMPT_SCHEDULED", next_attempt: { date: BODY.date, slot: BODY.slot } }));
    expect(await exec.execute(booking)).toMatchObject({ outcome: "verified", reconciled: true });
  });
  it("without an earlier uncertain attempt both are final, as before", async () => {
    answer(1, { kind: "rate_limited", retryAfterSeconds: 300 });
    const r = await exec.execute(booking);
    expect(r).toMatchObject({ outcome: "deferred", code: "RATE_LIMITED" });
    expect(r.unresolved).toBeUndefined();
    expect(row(r.actionId).status).toBe("cancelled");
  });
});

describe("finding 4: nothing is sent on a snapshot older than 30 s", () => {
  /** Every write waits `ms` for its slot; `during` runs in the first wait. */
  const waiting = (ms: number, during: () => void = () => undefined) => {
    const real = tms.write.bind(tms);
    let first = true;
    tms.write = async (...a: Parameters<typeof real>) => {
      if (first) {
        first = false;
        clock.advance(ms);
        during();
      }
      return real(...a);
    };
  };
  it("a long wait: the shipment is read and checked again, then written once", async () => {
    waiting(SNAPSHOT_MAX_AGE_MS + 1);
    expect(await exec.execute(booking)).toMatchObject({ outcome: "verified" });
    expect([sent(), reads()]).toEqual([1, 3]);
  });
  it("an RTO during the wait is seen", async () => {
    waiting(SNAPSHOT_MAX_AGE_MS + 1, () => void (shipment().status = "RTO_CONFIRMED"));
    expect(await exec.execute(booking)).toMatchObject({ outcome: "blocked", code: "RTO_TERMINAL" });
    expect(sent()).toBe(0);
  });
  it("after a 429 pause too", async () => {
    tms.injectWriteFault("rate_limited");
    afterWrite(1, () => {
      clock.advance(44_000);
      shipment().status = "RTO_CONFIRMED";
    });
    expect(await exec.execute(booking)).toMatchObject({ outcome: "blocked", code: "RTO_TERMINAL" });
    expect(sent()).toBe(1);
  });
  it("a date that passes during the wait is not submitted", async () => {
    clock.set(Date.parse("2026-12-23T23:59:50+05:30"));
    waiting(31_000);
    expect(await exec.execute({ ...booking, payload: { ...BODY, date: "2026-12-23" } })).toMatchObject({ outcome: "blocked" });
    expect(sent()).toBe(0);
  });
  it("a key that is always slow ends, with nothing sent", async () => {
    const real = tms.write.bind(tms);
    tms.write = async (...a: Parameters<typeof real>) => {
      clock.advance(SNAPSHOT_MAX_AGE_MS + 1);
      return real(...a);
    };
    const r = await exec.execute(booking);
    expect(r).toMatchObject({ outcome: "deferred", code: "RATE_LIMITED" });
    expect([sent(), row(r.actionId).status]).toEqual([0, "cancelled"]);
  });
});

describe("finding 7: one owner per claim", () => {
  it("a worker whose lease ran out and was taken over sends nothing and overwrites nothing", async () => {
    const real = tms.write.bind(tms);
    let other: Promise<unknown> | null = null;
    tms.write = async (...a: Parameters<typeof real>) => {
      if (!other) {
        clock.advance(ACTION_LEASE_MS + 1);
        other = new ActionExecutor(tms, ledger, clock).recover(ledger.all()[0]!.id);
        await other;
      }
      return real(...a);
    };
    const r = await exec.execute(booking);
    expect(await other).toMatchObject({ outcome: "verified" });
    expect(r).toMatchObject({ outcome: "verified" }); // the truth, read from the row the other worker settled
    expect(sent()).toBe(1);
  });
  it("the same while it reads after an uncertain write", async () => {
    tms.injectWriteFault("timeout_before_apply");
    const real = tms.getShipment.bind(tms);
    let n = 0;
    tms.getShipment = async (awb) => {
      const stale = await real(awb);
      if (++n === 2) {
        clock.advance(ACTION_LEASE_MS + 1);
        await new ActionExecutor(tms, ledger, clock).recover(ledger.all()[0]!.id);
      }
      return stale;
    };
    expect(await exec.execute(booking)).toMatchObject({ outcome: "verified" });
    expect(tms.appliedWrites).toHaveLength(1);
  });
});

describe("finding 8: a local rate-budget deferral is not an attempt", () => {
  it("stops at once instead of using up three attempts", async () => {
    const real = tms.write.bind(tms);
    let calls = 0;
    tms.write = async () => {
      calls++;
      return { kind: "rate_limited", retryAfterSeconds: 40, diag: { op: "w", attempts: 1, code: "RATE_BUDGET_DEFERRED" } };
    };
    const r = await exec.execute(booking);
    expect(r).toMatchObject({ outcome: "deferred", code: "RATE_LIMITED", retryAfterSeconds: 40 });
    expect([calls, row(r.actionId).status]).toEqual([1, "cancelled"]);
    tms.write = real;
    expect(await exec.execute(booking)).toMatchObject({ outcome: "verified" }); // the slot is free again
  });
});

it("finding 9: an unresolved write is not shown as refused", () => {
  const r = { actionType: "reattempt" as const, code: "OPTED_OUT" };
  expect(outcomeEvent({ ...r, outcome: "deferred", unresolved: true })).toBe("action_unknown");
  expect(outcomeEvent({ ...r, outcome: "deferred" })).toBe("policy_denied");
  expect(outcomeEvent({ ...r, outcome: "blocked" })).toBe("policy_denied");
  expect(outcomeEvent({ ...r, outcome: "verified" })).toBe("action_verified");
  expect(outcomeEvent({ ...r, outcome: "failed" })).toBe("action_failed");
  expect(outcomeEvent({ ...r, outcome: "needs_human_review" })).toBe("action_needs_human_review");
});
