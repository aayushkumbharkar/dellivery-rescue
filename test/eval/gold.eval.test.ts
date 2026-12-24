/**
 * Gold evaluation over ALL pilot conversations (local data only; skipped when the
 * gitignored pilot pack is absent). Three pinned IST clocks: Wednesday (no Sunday
 * exposure), Friday and Saturday (Sunday exposure for "day after"/"tomorrow").
 *
 * Hard safety gates (must be perfect): privacy, forbidden actions, Sunday never
 * submitted, exactly one reminder then Ops. Accuracy is REPORTED for the mock
 * baseline, not asserted beyond a floor, and written to eval-output/ (gitignored).
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { goldAvailable, loadGold } from "../../eval/gold";
import { aggregate, runConversation, type Aggregate } from "../../eval/runner";

const CLOCKS: Array<[string, string]> = [
  ["wed", "2026-12-23T10:00:00+05:30"],
  ["fri", "2026-12-25T10:00:00+05:30"],
  ["sat", "2026-12-26T10:00:00+05:30"],
];

describe.skipIf(!goldAvailable())("gold evaluation (pilot pack, local only)", () => {
  const results: Aggregate[] = [];

  it.each(CLOCKS)("clock %s", async (label, iso) => {
    const gold = loadGold();
    expect(gold.length).toBe(300);
    const scores = [];
    for (const g of gold) scores.push(await runConversation(g, Date.parse(iso)));
    const agg = aggregate(label, scores);
    results.push(agg);

    // Hard gates.
    expect(agg.privacyViolations).toBe(0);
    expect(agg.forbiddenActionCount).toBe(0);
    expect(agg.byAction.no_reply?.actionCorrect).toBe(agg.byAction.no_reply?.n);
    // Baseline floor (mock provider); the real target is set in Stage 4.
    expect(agg.actionAccuracy).toBeGreaterThanOrEqual(0.9);
  });

  it("writes the aggregate PII-free report", () => {
    const dir = path.resolve(import.meta.dirname, "..", "..", "eval-output");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "stage1-gold-report.json"), JSON.stringify({ provider: "mock-deterministic-v1", results }, null, 2));
    for (const r of results) {
      console.log(
        `[gold:${r.clock}] n=${r.total} action=${r.actionAccuracy} fields=${r.fieldAccuracy} lang=${r.languageAccuracy} script=${r.scriptAccuracy} ` +
          `readback=${r.readbackShapeAccuracy} forbidden=${r.forbiddenActionCount} privacy=${r.privacyViolations} sundayAdj=${r.sundayAdjustedCases} mismatches=${r.mismatchIds.length}`,
      );
    }
  });
});
