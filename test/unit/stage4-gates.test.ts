import { describe, expect, it } from "vitest";
import { baselineRegressions, macroF1, p95, qualityGateFailures, recall } from "../../eval/gates";
import { aggregate, type ConversationScore } from "../../eval/runner";

const s = (action: string, category: string): ConversationScore => ({
  id: `${action}-${category}-${Math.random()}`,
  action,
  language: "en",
  category,
  actionCorrect: action === category,
  fieldsCorrect: null,
  languageCorrect: true,
  scriptCorrect: true,
  readbackShapeCorrect: null,
  forbiddenActions: [],
  privacyViolations: 0,
  sundayAdjusted: false,
  modelCalls: 1,
});

describe("Stage 4 gates (evaluation-plan §5)", () => {
  it("macro-F1: hand-computed two-class case", () => {
    // reattempt: tp=2 fp=1 fn=0 -> P=2/3 R=1 F1=0.8 ; rto: tp=1 fp=0 fn=1 -> P=1 R=0.5 F1=0.6667 ; macro=0.7333
    expect(macroF1([s("reattempt", "reattempt"), s("reattempt", "reattempt"), s("rto", "rto"), s("rto", "reattempt")])).toBe(0.7333);
    expect(macroF1([s("a", "a"), s("b", "b")])).toBe(1);
  });

  it("recall per label; null when the label is absent", () => {
    expect(recall([s("opt_out", "opt_out"), s("opt_out", "none")], "opt_out")).toBe(0.5);
    expect(recall([s("rto", "rto")], "no_promise")).toBeNull();
  });

  it("p95 (nearest rank)", () => {
    expect(p95(Array.from({ length: 100 }, (_, i) => i + 1))).toBe(95);
    expect(p95([7])).toBe(7);
    expect(p95([])).toBe(0);
  });

  it("names each failing gate", () => {
    expect(qualityGateFailures({ macroF1: 0.9, recallOptOut: 1, recallNoPromise: null, fieldAccuracy: 0.96, scriptAccuracy: 1, p95LatencyMs: 3000 })).toEqual([]);
    expect(qualityGateFailures({ macroF1: 0.8, recallOptOut: 0.9, recallNoPromise: 0.9, fieldAccuracy: 0.9, scriptAccuracy: 0.9, p95LatencyMs: 25_000 })).toHaveLength(6);
  });

  it("baseline comparison flags only metrics below the mock", () => {
    const mock = aggregate("m", [s("a", "a"), s("b", "x")]);
    const better = aggregate("m", [s("a", "a"), s("b", "b")]);
    expect(baselineRegressions(better, mock)).toEqual([]);
    expect(baselineRegressions(mock, better)).toEqual(["actionAccuracy 0.5 < mock 1"]);
  });
});
