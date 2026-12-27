/** Metric arithmetic on hand-written facts. SQL gathering is covered by test/workers/console-metrics.test.ts. */
import { describe, expect, it } from "vitest";
import { computeMetrics, percentile, type CaseFacts } from "../../src/worker/console/metrics";

const MIN = 60_000;
const fact = (o: Partial<CaseFacts> & { caseId: string }): CaseFacts => ({
  shipmentId: `shp_${o.caseId}`, createdAt: 0, attemptNo: 1, attemptedAt: 0, caseStatus: "open", firstOutboundAt: null, hasInbound: false,
  politeClosedAt: null, verified: [], laterBooking: false, lastReviewAt: null, rtoByUs: false, shipmentStatus: "NDR", deliveredAt: null, suppressed: false, escalationTriggers: [], ...o,
});

describe("percentile", () => {
  it("median averages the two middle values; p90 is nearest-rank", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([40, 10, 30, 20], 50)).toBe(25);
    expect(percentile([10, 20, 30], 50)).toBe(20);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
    expect(percentile([5], 90)).toBe(5);
  });
});

describe("rescue honesty (M4.5)", () => {
  const rebooked = fact({ caseId: "a", verified: [{ type: "reattempt", at: 10 * MIN, date: "2026-12-24" }] });

  it("a reschedule alone is not a rescue; with no delivered signal the metrics are unavailable, not zero", () => {
    const m = computeMetrics([rebooked], { today: "2026-12-27", costMicroUsd: null });
    expect(m.reattemptScheduled).toBe(1);
    expect(m.rescued).toMatchObject({ value: null, status: "unavailable" });
    expect(m.rescueRate).toBeNull();
    expect(m.reattemptSuccess.rate).toBeNull();
  });

  it("delivery before the verified booking does not count, and one delivery rescues only the latest booking", () => {
    const early = computeMetrics([{ ...rebooked, deliveredAt: 5 * MIN }], { today: "2026-12-27", costMicroUsd: null });
    expect(early.rescued.value).toBe(0);
    const two = computeMetrics(
      [
        { ...rebooked, shipmentId: "s", deliveredAt: 90 * MIN },
        { ...rebooked, caseId: "b", shipmentId: "s", attemptNo: 2, deliveredAt: 90 * MIN, verified: [{ type: "reattempt", at: 50 * MIN, date: "2026-12-25" }] },
      ],
      { today: "2026-12-27", costMicroUsd: null },
    );
    expect(two.rescued.value).toBe(1);
  });

  it("cost falls back to per verified action, labelled, when nothing is rescued", () => {
    const m = computeMetrics([rebooked], { today: "2026-12-27", costMicroUsd: 900 });
    expect(m.cost).toEqual({ totalMicroUsd: 900, perUnitMicroUsd: 900, unit: "verified_action" });
    expect(computeMetrics([rebooked], { today: "2026-12-27", costMicroUsd: null }).cost).toBeNull();
  });

  it("a cohort whose own bookings show no delivery is unavailable, not zero", () => {
    const m = computeMetrics([rebooked, fact({ caseId: "x", deliveredAt: 5 * MIN })], { today: "2026-12-27", costMicroUsd: null });
    expect(m.rescued).toMatchObject({ value: null, status: "unavailable" });
    expect([m.rescueRate, m.reattemptSuccess.rate]).toEqual([null, null]);
  });

  it("a booking on a later attempt outside the date range keeps the delivery", () => {
    const m = computeMetrics([{ ...rebooked, deliveredAt: 90 * MIN, laterBooking: true }], { today: "2026-12-27", costMicroUsd: null });
    expect(m.rescued.value).toBe(0);
  });
});

describe("RTO and resolved", () => {
  it("our own RTO is not also counted as reported by the TMS, and a TMS RTO counts once per shipment", () => {
    const m = computeMetrics(
      [
        fact({ caseId: "a1", shipmentId: "a", shipmentStatus: "RTO_CONFIRMED", rtoByUs: true }),
        fact({ caseId: "a2", shipmentId: "a", attemptNo: 2, shipmentStatus: "RTO_CONFIRMED", rtoByUs: true, verified: [{ type: "rto", at: MIN, date: null }] }),
        fact({ caseId: "b1", shipmentId: "b", shipmentStatus: "RTO_CONFIRMED" }),
        fact({ caseId: "b2", shipmentId: "b", attemptNo: 2, shipmentStatus: "RTO_CONFIRMED" }),
      ],
      { today: "2026-12-27", costMicroUsd: null },
    );
    expect(m.rto).toEqual({ verifiedByUs: 1, reportedByTms: 1, shareOfCases: 0.5 });
  });

  it("a review that a later verified action settled does not hide the resolution", () => {
    const done = fact({ caseId: "a", lastReviewAt: 5 * MIN, verified: [{ type: "address_update", at: 9 * MIN, date: null }] });
    expect(computeMetrics([done], { today: "2026-12-27", costMicroUsd: null }).resolved).toBe(1);
    expect(computeMetrics([{ ...done, lastReviewAt: 10 * MIN }], { today: "2026-12-27", costMicroUsd: null }).resolved).toBe(0);
  });
});
