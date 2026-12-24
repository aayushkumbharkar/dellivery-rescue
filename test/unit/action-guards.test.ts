import { describe, expect, it } from "vitest";
import { evaluateWriteGuards, type GuardInput } from "../../src/domain/policy/action-guards";
import type { ShipmentSnapshot } from "../../src/shared/contracts/domain";

const NOW = 1_800_000_000_000;
const snap = (over: Partial<ShipmentSnapshot> = {}): ShipmentSnapshot => ({
  awb: "AWB1",
  status: "NDR",
  paymentMode: "COD",
  nextAttempt: null,
  optedOut: false,
  address: { line1: "x", landmark: null, city: "Mumbai", pincode: "400013" },
  paymentLink: null,
  timelineEvents: ["DELIVERY_FAILED"],
  readAt: NOW - 1000,
  ...over,
});
const input = (over: Partial<GuardInput> = {}): GuardInput => ({
  actionType: "reattempt",
  snapshot: snap(),
  local: { verifiedRto: false, verifiedOptOut: false, activeReattempt: false, inFlightActionId: null },
  now: NOW,
  ...over,
});

describe("write guards (application enforces what the TMS does not)", () => {
  it("allows a first reattempt on a fresh NDR snapshot", () => {
    expect(evaluateWriteGuards(input())).toEqual({ allowed: true });
  });

  it("requires a fresh shipment read before any write", () => {
    expect(evaluateWriteGuards(input({ snapshot: snap({ readAt: NOW - 60_000 }) }))).toMatchObject({
      allowed: false, code: "SNAPSHOT_STALE", disposition: "deny",
    });
  });

  describe("at most one active/verified reattempt per AWB", () => {
    it("local ledger already has an active reattempt -> human review", () => {
      expect(evaluateWriteGuards(input({ local: { ...input().local, activeReattempt: true } }))).toMatchObject({
        allowed: false, code: "REATTEMPT_ALREADY_ACTIVE", disposition: "needs_human_review",
      });
    });
    it("TMS already shows a booking (e.g. made elsewhere) -> human review, never overwrite", () => {
      const r = evaluateWriteGuards(input({ snapshot: snap({ status: "REATTEMPT_SCHEDULED", nextAttempt: { date: "2026-12-24", slot: "morning" } }) }));
      expect(r).toMatchObject({ allowed: false, code: "BOOKING_CHANGE_REQUIRES_HUMAN", disposition: "needs_human_review" });
    });
  });

  describe("RTO is terminal", () => {
    for (const actionType of ["reattempt", "address_update", "payment_mode", "rto"] as const) {
      it(`${actionType} after verified RTO is refused (any initiator)`, () => {
        expect(evaluateWriteGuards(input({ actionType, initiator: "operator", local: { ...input().local, verifiedRto: true } }))).toMatchObject({
          allowed: false, code: "RTO_TERMINAL",
        });
        expect(evaluateWriteGuards(input({ actionType, local: { ...input().local, verifiedRto: true } }))).toMatchObject({
          allowed: false, code: "RTO_TERMINAL",
        });
        expect(evaluateWriteGuards(input({ actionType, snapshot: snap({ status: "RTO_CONFIRMED" }) }))).toMatchObject({
          allowed: false, code: "RTO_TERMINAL",
        });
      });
    }
  });

  it("recording an opt-out is still allowed after RTO (STOP is never blocked)", () => {
    expect(evaluateWriteGuards(input({ actionType: "opt_out", local: { ...input().local, verifiedRto: true } }))).toEqual({ allowed: true });
    expect(evaluateWriteGuards(input({ actionType: "opt_out", snapshot: snap({ status: "RTO_CONFIRMED" }) }))).toEqual({ allowed: true });
  });

  it("opt-out blocks new customer/system recovery writes but not operator actions", () => {
    for (const initiator of ["agent", "system"] as const) {
      expect(evaluateWriteGuards(input({ initiator, snapshot: snap({ optedOut: true }) }))).toMatchObject({ allowed: false, code: "OPTED_OUT" });
    }
    expect(evaluateWriteGuards(input({ actionType: "rto", initiator: "operator", snapshot: snap({ optedOut: true }) }))).toEqual({ allowed: true });
  });

  it("no mutation after opt-out; repeating opt-out is a no-op", () => {
    expect(evaluateWriteGuards(input({ snapshot: snap({ optedOut: true }) }))).toMatchObject({ allowed: false, code: "OPTED_OUT" });
    expect(evaluateWriteGuards(input({ actionType: "opt_out", snapshot: snap({ optedOut: true }) }))).toMatchObject({
      allowed: false, code: "ALREADY_OPTED_OUT", disposition: "noop",
    });
  });

  it("serializes actions per shipment: another in-flight action blocks", () => {
    expect(evaluateWriteGuards(input({ actionType: "address_update", local: { ...input().local, inFlightActionId: "act_1" } }))).toMatchObject({
      allowed: false, code: "ACTION_IN_FLIGHT", disposition: "retry_later",
    });
  });

  it("opt-out is allowed even while another action is in flight (suppression must not wait)", () => {
    expect(evaluateWriteGuards(input({ actionType: "opt_out", local: { ...input().local, inFlightActionId: "act_1" } }))).toEqual({ allowed: true });
  });

  it("unknown TMS status is not treated as actionable", () => {
    expect(evaluateWriteGuards(input({ actionType: "address_update", snapshot: snap({ status: "IN_TRANSIT" }) }))).toMatchObject({
      allowed: false, code: "STATUS_NOT_ACTIONABLE", disposition: "needs_human_review",
    });
  });
});
