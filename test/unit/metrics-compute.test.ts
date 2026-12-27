/** Metric arithmetic on hand-written facts. SQL gathering is covered by test/workers/console-metrics.test.ts. */
import { describe, expect, it } from "vitest";
import { computeMetrics, percentile, type CaseFacts } from "../../src/worker/console/metrics";

const MIN = 60_000;
const fact = (o: Partial<CaseFacts> & { caseId: string }): CaseFacts => ({
  shipmentId: `shp_${o.caseId}`, createdAt: 0, attemptNo: 1, attemptedAt: 0, caseStatus: "open", firstOutboundAt: null, hasInbound: false,
  politeClosedAt: null, verified: [], needsReview: false, shipmentStatus: "NDR", deliveredAt: null, suppressed: false, escalationTriggers: [], ...o,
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
    const m = computeMetrics([rebooked], { today: "2026-12-27", deliverySignalSeen: false, costMicroUsd: null });
    expect(m.reattemptScheduled).toBe(1);
    expect(m.rescued).toMatchObject({ value: null, status: "unavailable" });
    expect(m.rescueRate).toBeNull();
    expect(m.reattemptSuccess.rate).toBeNull();
  });

  it("delivery before the verified booking does not count, and one delivery rescues only the latest booking", () => {
    const early = computeMetrics([{ ...rebooked, deliveredAt: 5 * MIN }], { today: "2026-12-27", deliverySignalSeen: true, costMicroUsd: null });
    expect(early.rescued.value).toBe(0);
    const two = computeMetrics(
      [
        { ...rebooked, shipmentId: "s", deliveredAt: 90 * MIN },
        { ...rebooked, caseId: "b", shipmentId: "s", attemptNo: 2, deliveredAt: 90 * MIN, verified: [{ type: "reattempt", at: 50 * MIN, date: "2026-12-25" }] },
      ],
      { today: "2026-12-27", deliverySignalSeen: true, costMicroUsd: null },
    );
    expect(two.rescued.value).toBe(1);
  });

  it("cost falls back to per verified action, labelled, when nothing is rescued", () => {
    const m = computeMetrics([rebooked], { today: "2026-12-27", deliverySignalSeen: false, costMicroUsd: 900 });
    expect(m.cost).toEqual({ totalMicroUsd: 900, perUnitMicroUsd: 900, unit: "verified_action" });
    expect(computeMetrics([rebooked], { today: "2026-12-27", deliverySignalSeen: false, costMicroUsd: null }).cost).toBeNull();
  });
});
