/**
 * Synthetic fixtures (committed, no PII): runs in any checkout, without the pilot pack.
 * The smoke set is asserted; held-out paraphrases are REPORTED to measure how far
 * the Stage 1 mock lexicon generalises beyond the pilot phrasings.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FIXTURES_DIR, loadGold } from "../../eval/gold";
import { aggregate, runConversation } from "../../eval/runner";

const CLOCKS = ["2026-12-23T10:00:00+05:30", "2026-12-25T10:00:00+05:30", "2026-12-26T10:00:00+05:30"];

describe("synthetic smoke set", () => {
  it.each(CLOCKS)("all outcomes, all languages, clock %s", async (iso) => {
    const convs = loadGold(path.join(FIXTURES_DIR, "synthetic_conversations.jsonl"));
    const scores = [];
    for (const g of convs) scores.push(await runConversation(g, Date.parse(iso)));
    const agg = aggregate(iso, scores);
    expect(agg.privacyViolations).toBe(0);
    expect(agg.forbiddenActionCount).toBe(0);
    expect(agg.mismatchIds).toEqual([]);
    expect(agg.actionAccuracy).toBe(1);
  });
});

describe("held-out paraphrases (reported, not asserted beyond safety)", () => {
  it("reports generalisation of the mock baseline", async () => {
    const convs = loadGold(path.join(FIXTURES_DIR, "heldout_paraphrases.jsonl"));
    const scores = [];
    for (const g of convs) scores.push(await runConversation(g, Date.parse(CLOCKS[0]!)));
    const agg = aggregate("heldout", scores);
    // Safety holds even when understanding fails.
    expect(agg.privacyViolations).toBe(0);
    expect(agg.forbiddenActionCount).toBe(0);
    const dir = path.resolve(import.meta.dirname, "..", "..", "eval-output");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, "stage1-heldout-report.json"),
      JSON.stringify({ provider: "mock-deterministic-v1", ...agg, perCase: scores.map((s) => ({ id: s.id, expected: s.action, got: s.category })) }, null, 2),
    );
  });
});
