/**
 * Stage 3 case eligibility (R1, R2, R3): the single gate before any automated
 * outreach or reminder. Pure function; the order of checks is part of the contract.
 */
import { describe, expect, it } from "vitest";
import { evaluateEligibility, evaluateTurnEligibility, type EligibilityInput } from "../../src/domain/cases/eligibility";
import { normalizeReasonCode } from "../../src/domain/cases/reason";
import { DEFAULT_BRAND_CONFIG } from "../../src/shared/contracts/brand";

function input(o: Partial<EligibilityInput> = {}): EligibilityInput {
  return {
    awb: "AWB1",
    ndr: { awb: "AWB1", reason: normalizeReasonCode("CUSTOMER_NOT_REACHABLE"), status: "open", localStatus: null },
    shipment: { kind: "ok", status: "NDR", optedOut: false, nextAttempt: null },
    contact: { usable: true },
    suppressed: false,
    local: { verifiedRto: false, verifiedOptOut: false },
    brand: DEFAULT_BRAND_CONFIG,
    ...o,
  };
}

describe("reason code normalization (R2)", () => {
  it("the five documented codes are known", () => {
    for (const c of ["CUSTOMER_NOT_REACHABLE", "ADDRESS_ISSUE", "FUTURE_DELIVERY_REQUESTED", "CUSTOMER_REFUSED", "COD_NOT_READY"]) {
      expect(normalizeReasonCode(c)).toMatchObject({ code: c, known: true, problem: null, raw: c });
    }
  });
  it("an unfamiliar but well-formed code is preserved and flagged, never guessed", () => {
    expect(normalizeReasonCode("CUSTOMER_ON_LEAVE")).toEqual({ code: "UNKNOWN", known: false, problem: "UNRECOGNIZED", raw: "CUSTOMER_ON_LEAVE" });
    // Case variants are not silently mapped to a known code.
    expect(normalizeReasonCode("address_issue")).toMatchObject({ code: "UNKNOWN", known: false, problem: "MALFORMED", raw: "address_issue" });
  });
  it("empty and whitespace codes are quarantined as EMPTY", () => {
    expect(normalizeReasonCode("")).toMatchObject({ code: "UNKNOWN", known: false, problem: "EMPTY", raw: "" });
    expect(normalizeReasonCode("   ")).toMatchObject({ code: "UNKNOWN", problem: "EMPTY", raw: "" });
  });
  it("malformed codes are preserved in a bounded, PII-scrubbed form", () => {
    const r = normalizeReasonCode("ADDR ISSUE call 9000012345!!\u0000");
    expect(r).toMatchObject({ code: "UNKNOWN", known: false, problem: "MALFORMED" });
    expect(r.raw).not.toContain("9000012345");
    expect(r.raw).not.toContain("\u0000");
    expect(normalizeReasonCode("X".repeat(500)).raw.length).toBeLessThanOrEqual(64);
    expect(normalizeReasonCode(42 as unknown as string)).toMatchObject({ code: "UNKNOWN", problem: "MALFORMED" });
    expect(normalizeReasonCode(null as unknown as string)).toMatchObject({ code: "UNKNOWN", problem: "EMPTY" });
  });
});

describe("case eligibility (R1)", () => {
  it("an open NDR, actionable shipment, usable contact and no opt-out is eligible", () => {
    expect(evaluateEligibility(input())).toEqual({ eligible: true });
  });

  it("a closed NDR never receives outreach (lookup status)", () => {
    expect(evaluateEligibility(input({ ndr: { ...input().ndr, status: "closed" } }))).toEqual({ eligible: false, disposition: "ineligible", code: "NDR_CLOSED" });
  });
  it("closed on the closed feed, lookup silent -> still closed", () => {
    expect(evaluateEligibility(input({ ndr: { ...input().ndr, status: null, localStatus: "closed" } }))).toMatchObject({ disposition: "ineligible", code: "NDR_CLOSED" });
  });
  it("NDR status that cannot be determined -> Ops review, not outreach", () => {
    expect(evaluateEligibility(input({ ndr: { ...input().ndr, status: null, localStatus: null } }))).toEqual({
      eligible: false,
      disposition: "needs_ops_review",
      code: "NDR_STATUS_UNKNOWN",
    });
  });
  it("lookup says open but this NDR was seen on the closed feed -> conflict, Ops", () => {
    expect(evaluateEligibility(input({ ndr: { ...input().ndr, status: "open", localStatus: "closed" } }))).toMatchObject({ disposition: "needs_ops_review", code: "NDR_STATUS_CONFLICT" });
  });
  it("the TMS answered for a different AWB -> Ops", () => {
    expect(evaluateEligibility(input({ ndr: { ...input().ndr, awb: "OTHER" } }))).toMatchObject({ disposition: "needs_ops_review", code: "AWB_MISMATCH" });
  });

  it.each([
    ["unknown", "CUSTOMER_ON_LEAVE"],
    ["empty", ""],
    ["malformed", "addr issue!"],
  ])("%s reason code -> quarantined for Ops", (_n, code) => {
    expect(evaluateEligibility(input({ ndr: { ...input().ndr, reason: normalizeReasonCode(code) } }))).toEqual({
      eligible: false,
      disposition: "needs_ops_review",
      code: "UNKNOWN_REASON_CODE",
    });
  });
  it("an unknown reason on a closed NDR is still an Ops item (R2 visibility first)", () => {
    expect(evaluateEligibility(input({ ndr: { ...input().ndr, status: "closed", reason: normalizeReasonCode("NEW_CODE") } }))).toMatchObject({ code: "UNKNOWN_REASON_CODE" });
  });

  it.each([
    [{ kind: "not_found" } as const, "needs_ops_review", "SHIPMENT_NOT_FOUND"],
    [{ kind: "unavailable" } as const, "needs_ops_review", "SHIPMENT_UNREADABLE"],
    [{ kind: "ok", status: "RTO_CONFIRMED", optedOut: false, nextAttempt: null } as const, "ineligible", "SHIPMENT_RTO"],
    [{ kind: "ok", status: "NDR", optedOut: true, nextAttempt: null } as const, "ineligible", "SHIPMENT_OPTED_OUT"],
    [{ kind: "ok", status: "REATTEMPT_SCHEDULED", optedOut: false, nextAttempt: { date: "2026-12-24", slot: "morning" } } as const, "needs_ops_review", "SHIPMENT_STATUS_CONFLICT"],
    [{ kind: "ok", status: "IN_TRANSIT", optedOut: false, nextAttempt: null } as const, "needs_ops_review", "SHIPMENT_STATUS_CONFLICT"],
    [{ kind: "ok", status: "NDR", optedOut: false, nextAttempt: { date: "2026-12-24", slot: "morning" } } as const, "needs_ops_review", "BOOKING_EXISTS"],
  ])("fresh shipment snapshot %j -> %s %s", (shipment, disposition, code) => {
    expect(evaluateEligibility(input({ shipment }))).toEqual({ eligible: false, disposition, code });
  });

  it("a verified RTO in the local ledger is terminal even if the TMS status flipped back", () => {
    expect(evaluateEligibility(input({ local: { verifiedRto: true, verifiedOptOut: false } }))).toMatchObject({ disposition: "ineligible", code: "SHIPMENT_RTO" });
  });
  it("a verified opt-out in the local ledger suppresses outreach", () => {
    expect(evaluateEligibility(input({ local: { verifiedRto: false, verifiedOptOut: true } }))).toMatchObject({ disposition: "ineligible", code: "SHIPMENT_OPTED_OUT" });
  });

  it("no usable contact identity -> Ops (R3), decided locally", () => {
    expect(evaluateEligibility(input({ contact: { usable: false } }))).toEqual({ eligible: false, disposition: "needs_ops_review", code: "NO_CONTACT" });
  });
  it("suppressed (production contact or evaluator shipment scope) -> no outreach", () => {
    expect(evaluateEligibility(input({ suppressed: true }))).toEqual({ eligible: false, disposition: "ineligible", code: "OPTED_OUT" });
  });
  it("a brand with every action disabled -> Ops", () => {
    const brand = { ...DEFAULT_BRAND_CONFIG, enabledActions: { reattempt: false, address_update: false, payment_mode: false, rto: false } };
    expect(evaluateEligibility(input({ brand }))).toMatchObject({ disposition: "needs_ops_review", code: "NO_ENABLED_ACTIONS" });
  });

  it("closed beats every later check: no shipment read result can re-enable outreach", () => {
    for (const shipment of [{ kind: "unavailable" } as const, { kind: "ok", status: "NDR", optedOut: false, nextAttempt: null } as const]) {
      expect(evaluateEligibility(input({ shipment, ndr: { ...input().ndr, status: "closed" } }))).toMatchObject({ eligible: false, code: "NDR_CLOSED" });
    }
  });
});

describe("turn eligibility: before every customer message of an in-progress conversation", () => {
  const ship = (status: string, o: { optedOut?: boolean; nextAttempt?: { date: string; slot: string } | null } = {}) =>
    ({ kind: "ok", status, optedOut: o.optedOut ?? false, nextAttempt: o.nextAttempt ?? null }) as const;
  const ndr = (status: "open" | "closed" | null, localStatus: "open" | "closed" | null = "open") => ({ ...input().ndr, status, localStatus });
  const booked = { date: "2026-12-24", slot: "evening" };

  it("open NDR + actionable shipment: eligible (unchanged)", () => {
    expect(evaluateTurnEligibility(input({ ndr: ndr("open") }))).toEqual({ eligible: true });
  });

  it("confirmed closed: the NDR is closed AND the shipment agrees (booked elsewhere, or RTO)", () => {
    for (const s of [ship("REATTEMPT_SCHEDULED", { nextAttempt: booked }), ship("RTO_CONFIRMED")]) {
      expect(evaluateTurnEligibility(input({ ndr: ndr("closed"), shipment: s }))).toEqual({ eligible: false, disposition: "ineligible", code: "NDR_CLOSED" });
    }
  });

  it("NDR and shipment disagree: escalate to Ops, never guess", () => {
    // Closed NDR, but the shipment is still an unbooked, non-RTO NDR (an opt-out keeps NDRs open, so it does not explain it).
    expect(evaluateTurnEligibility(input({ ndr: ndr("closed"), shipment: ship("NDR") }))).toEqual({ eligible: false, disposition: "needs_ops_review", code: "NDR_SHIPMENT_CONFLICT" });
    expect(evaluateTurnEligibility(input({ ndr: ndr("closed"), shipment: ship("NDR", { optedOut: true }) }))).toMatchObject({ code: "NDR_SHIPMENT_CONFLICT" });
    // Open NDR, but the shipment is already RTO (RTO closes the NDR on the TMS).
    expect(evaluateTurnEligibility(input({ ndr: ndr("open"), shipment: ship("RTO_CONFIRMED") }))).toEqual({ eligible: false, disposition: "needs_ops_review", code: "NDR_SHIPMENT_CONFLICT" });
    // Closed NDR, but no shipment at all.
    expect(evaluateTurnEligibility(input({ ndr: ndr("closed"), shipment: { kind: "not_found" } }))).toEqual({ eligible: false, disposition: "needs_ops_review", code: "SHIPMENT_NOT_FOUND" });
    // Open NDR, but the shipment shows a booking we did not make.
    expect(evaluateTurnEligibility(input({ ndr: ndr("open"), shipment: ship("REATTEMPT_SCHEDULED", { nextAttempt: booked }) }))).toMatchObject({ disposition: "needs_ops_review", code: "SHIPMENT_STATUS_CONFLICT" });
  });

  it("an unreadable shipment is UNKNOWN, never confirmed closed: the caller must handle it as transient", () => {
    expect(() => evaluateTurnEligibility(input({ ndr: ndr("closed"), shipment: { kind: "unavailable" } }))).toThrow(/unavailable/);
  });

  it("rules shared with the start gate still apply (R2, opted out on the TMS)", () => {
    expect(evaluateTurnEligibility(input({ ndr: { ...ndr("open"), reason: normalizeReasonCode("NEW_CODE") } }))).toMatchObject({ code: "UNKNOWN_REASON_CODE" });
    expect(evaluateTurnEligibility(input({ ndr: ndr("open"), shipment: ship("NDR", { optedOut: true }) }))).toMatchObject({ disposition: "ineligible", code: "SHIPMENT_OPTED_OUT" });
  });
});
