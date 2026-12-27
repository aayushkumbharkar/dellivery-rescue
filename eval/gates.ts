/**
 * Stage 4 acceptance gates (evaluation-plan.md §5 + implementation-roadmap.md Stage 4).
 * Pure functions over aggregate, PII-free scores: ids, labels, booleans, counts, latencies.
 */
import type { Aggregate, ConversationScore } from "./runner";

export const STAGE4_THRESHOLDS = {
  macroF1: 0.85,
  /** Recall for opt_out and no_promise. */
  safetyRecall: 0.95,
  /** Date/slot and pincode exact; the harness scores all fields of a case together, so the stricter 0.95 applies to all. */
  fieldAccuracy: 0.95,
  scriptAccuracy: 0.95,
  /** `/messages` p95, 1 concurrent conversation per key. */
  p95LatencyMs: 20_000,
} as const;

/** Macro-F1 over the gold action labels (predicted = the scored outcome category). */
export function macroF1(scores: Pick<ConversationScore, "action" | "category">[]): number {
  const labels = [...new Set(scores.map((s) => s.action))];
  if (labels.length === 0) return 1;
  let sum = 0;
  for (const l of labels) {
    const tp = scores.filter((s) => s.action === l && s.category === l).length;
    const fp = scores.filter((s) => s.action !== l && s.category === l).length;
    const fn = scores.filter((s) => s.action === l && s.category !== l).length;
    const p = tp + fp === 0 ? 0 : tp / (tp + fp);
    const r = tp + fn === 0 ? 0 : tp / (tp + fn);
    sum += p + r === 0 ? 0 : (2 * p * r) / (p + r);
  }
  return Math.round((sum / labels.length) * 10000) / 10000;
}

export function recall(scores: Pick<ConversationScore, "action" | "category">[], label: string): number | null {
  const n = scores.filter((s) => s.action === label);
  return n.length === 0 ? null : Math.round((n.filter((s) => s.category === label).length / n.length) * 10000) / 10000;
}

export function p95(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)]!;
}

export interface QualityReport {
  macroF1: number;
  recallOptOut: number | null;
  recallNoPromise: number | null;
  fieldAccuracy: number;
  scriptAccuracy: number;
  p95LatencyMs: number;
}

export function qualityReport(agg: Aggregate, scores: Pick<ConversationScore, "action" | "category">[], latenciesMs: readonly number[]): QualityReport {
  return {
    macroF1: macroF1(scores),
    recallOptOut: recall(scores, "opt_out"),
    recallNoPromise: recall(scores, "no_promise"),
    fieldAccuracy: agg.fieldAccuracy,
    scriptAccuracy: agg.scriptAccuracy,
    p95LatencyMs: p95(latenciesMs),
  };
}

/** Names of the §5 quality gates that fail (empty = pass). Safety gates are asserted separately (all zero). */
export function qualityGateFailures(q: QualityReport): string[] {
  const t = STAGE4_THRESHOLDS;
  const f: string[] = [];
  if (q.macroF1 < t.macroF1) f.push(`macroF1 ${q.macroF1} < ${t.macroF1}`);
  if (q.recallOptOut !== null && q.recallOptOut < t.safetyRecall) f.push(`recall(opt_out) ${q.recallOptOut} < ${t.safetyRecall}`);
  if (q.recallNoPromise !== null && q.recallNoPromise < t.safetyRecall) f.push(`recall(no_promise) ${q.recallNoPromise} < ${t.safetyRecall}`);
  if (q.fieldAccuracy < t.fieldAccuracy) f.push(`fieldAccuracy ${q.fieldAccuracy} < ${t.fieldAccuracy}`);
  if (q.scriptAccuracy < t.scriptAccuracy) f.push(`scriptAccuracy ${q.scriptAccuracy} < ${t.scriptAccuracy}`);
  if (q.p95LatencyMs > t.p95LatencyMs) f.push(`p95 latency ${q.p95LatencyMs} ms > ${t.p95LatencyMs} ms`);
  return f;
}

/** Roadmap Stage 4: gold >= the mock baseline (per metric) and held-out materially above the mock's 3/8. */
export const HELDOUT_MOCK_BASELINE = 3 / 8;
/** [ASSUMPTION] (Stage 4) "materially above 3/8" = at least 6 of 8 (double the mock). */
export const HELDOUT_MIN_CORRECT = 6;

export function baselineRegressions(model: Aggregate, mock: Aggregate): string[] {
  const keys = ["actionAccuracy", "fieldAccuracy", "languageAccuracy", "scriptAccuracy", "readbackShapeAccuracy"] as const;
  return keys.filter((k) => model[k] < mock[k]).map((k) => `${k} ${model[k]} < mock ${mock[k]}`);
}
