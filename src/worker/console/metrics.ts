/**
 * M5.5 metric arithmetic (definitions: docs/evaluation-plan.md §2, docs/stage-6-decisions.md).
 * Pure: the facts come from D1 (db/console-repo.ts), never from model claims.
 */
export type VerifiedType = "reattempt" | "address_update" | "payment_mode" | "rto" | "opt_out";

export interface CaseFacts {
  caseId: string;
  shipmentId: string;
  createdAt: number;
  attemptNo: number;
  attemptedAt: number | null;
  caseStatus: string;
  firstOutboundAt: number | null;
  hasInbound: boolean;
  politeClosedAt: number | null;
  verified: { type: VerifiedType; at: number; date: string | null }[];
  /** A later attempt of the same shipment has its own verified booking (it may be outside the cohort). */
  laterBooking: boolean;
  lastReviewAt: number | null;
  shipmentStatus: string;
  /** When a TMS read showed the shipment delivered. A booking is never a rescue (M4.5). */
  deliveredAt: number | null;
  /** We verified an RTO on this shipment, on any of its cases. */
  rtoByUs: boolean;
  suppressed: boolean;
  escalationTriggers: string[];
}

export interface Distribution {
  count: number;
  median: number | null;
  p90: number | null;
}

export interface Metrics {
  cases: number;
  contactAttempted: number;
  contactConfirmed: number;
  engaged: number;
  resolved: number;
  reattemptScheduled: number;
  rescued: { value: number | null; status: "unavailable" | "partial_coverage"; note: string };
  rescueRate: number | null;
  reattemptSuccess: { rescued: number | null; due: number; rate: number | null };
  rto: { verifiedByUs: number; reportedByTms: number; shareOfCases: number | null };
  optOuts: { suppressed: number; tmsVerified: number };
  escalations: { cases: number; byTrigger: Record<string, number> };
  timeToFirstContactMs: Distribution;
  resolutionTimeMs: Distribution;
  cost: { totalMicroUsd: number; perUnitMicroUsd: number | null; unit: "rescued_shipment" | "verified_action" } | null;
}

/** Median averages the two middle values; other percentiles are nearest-rank. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  if (p === 50) return (s[Math.floor((s.length - 1) / 2)]! + s[Math.ceil((s.length - 1) / 2)]!) / 2;
  return s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)]!;
}

const distribution = (v: number[]): Distribution => ({ count: v.length, median: percentile(v, 50), p90: percentile(v, 90) });

const booking = (f: CaseFacts) => f.verified.filter((v) => v.type === "reattempt" || v.type === "address_update");

export function computeMetrics(facts: readonly CaseFacts[], o: { today: string; costMicroUsd: number | null }): Metrics {
  const count = (p: (f: CaseFacts) => boolean) => facts.filter(p).length;
  const booked = facts.filter((f) => booking(f).length > 0);

  // One delivery rescues one case: the latest booked attempt of that shipment, if booked before delivery.
  const latest = new Map<string, CaseFacts>();
  for (const f of booked) {
    if (f.laterBooking) continue;
    const cur = latest.get(f.shipmentId);
    if (!cur || f.attemptNo > cur.attemptNo) latest.set(f.shipmentId, f);
  }
  const rescuedIds = new Set(
    [...latest.values()].filter((f) => f.deliveredAt !== null && booking(f).some((v) => v.at <= f.deliveredAt!)).map((f) => f.caseId),
  );
  // Without a delivered status on any booked shipment of THIS cohort there is nothing to measure.
  const deliverySeen = booked.some((f) => f.deliveredAt !== null);
  const rescued = deliverySeen ? rescuedIds.size : null;
  const due = booked.filter((f) => f.verified.some((v) => v.type === "reattempt" && v.date !== null && v.date < o.today));
  const dueRescued = deliverySeen ? due.filter((f) => rescuedIds.has(f.caseId)).length : null;

  const resolvedAt = (f: CaseFacts): number | null => {
    const reviewOpen = f.lastReviewAt !== null && !f.verified.some((v) => v.at > f.lastReviewAt!);
    if (reviewOpen || f.caseStatus === "escalated" || f.caseStatus === "needs_ops_review") return null;
    const times = [...f.verified.map((v) => v.at), ...(f.politeClosedAt === null ? [] : [f.politeClosedAt])];
    return times.length ? Math.min(...times) : null;
  };
  const resolutions = facts.flatMap((f) => {
    const t = resolvedAt(f);
    return t === null ? [] : [Math.max(0, t - f.createdAt)];
  });

  const ourRto = (f: CaseFacts) => f.verified.some((v) => v.type === "rto");
  const verifiedByUs = count(ourRto);
  const reportedByTms = new Set(facts.filter((f) => !f.rtoByUs && !ourRto(f) && f.shipmentStatus === "RTO_CONFIRMED").map((f) => f.shipmentId)).size;

  const byTrigger: Record<string, number> = {};
  for (const f of facts) for (const t of new Set(f.escalationTriggers)) byTrigger[t] = (byTrigger[t] ?? 0) + 1;

  const verifiedActions = facts.reduce((n, f) => n + f.verified.length, 0);
  const unit = rescued ? ("rescued_shipment" as const) : ("verified_action" as const);
  const divisor = rescued || verifiedActions;

  return {
    cases: facts.length,
    contactAttempted: count((f) => f.firstOutboundAt !== null),
    contactConfirmed: count((f) => f.hasInbound),
    engaged: count((f) => f.hasInbound),
    resolved: resolutions.length,
    reattemptScheduled: booked.length,
    rescued:
      rescued === null
        ? { value: null, status: "unavailable", note: "No TMS read has shown any of these booked shipments as delivered, so rescues cannot be measured." }
        : { value: rescued, status: "partial_coverage", note: "Delivery is seen only when a shipment happens to be read again; this is a lower bound." },
    rescueRate: rescued === null || facts.length === 0 ? null : rescued / facts.length,
    reattemptSuccess: { rescued: dueRescued, due: due.length, rate: dueRescued === null || due.length === 0 ? null : dueRescued / due.length },
    rto: { verifiedByUs, reportedByTms, shareOfCases: facts.length === 0 ? null : (verifiedByUs + reportedByTms) / facts.length },
    optOuts: { suppressed: count((f) => f.suppressed), tmsVerified: count((f) => f.verified.some((v) => v.type === "opt_out")) },
    escalations: { cases: count((f) => f.escalationTriggers.length > 0), byTrigger },
    timeToFirstContactMs: distribution(
      facts.flatMap((f) => (f.firstOutboundAt === null || f.attemptedAt === null ? [] : [Math.max(0, f.firstOutboundAt - f.attemptedAt)])),
    ),
    resolutionTimeMs: distribution(resolutions),
    cost: o.costMicroUsd === null ? null : { totalMicroUsd: o.costMicroUsd, perUnitMicroUsd: divisor ? o.costMicroUsd / divisor : null, unit },
  };
}
