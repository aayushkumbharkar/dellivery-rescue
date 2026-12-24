/**
 * Stage 3 §9: the 300 gold conversations through the ACTUAL evaluator API
 * (HTTP -> Hono -> service -> local D1 + Durable Objects -> fake TMS over fetch),
 * at the Wednesday, Friday and Saturday IST clocks. Skipped when the gitignored
 * pilot pack is absent. Synthetic smoke fixtures run in any checkout; the held-out
 * paraphrases are REPORTED with their failures visible (never tuned against).
 *
 * Hard gates (must be perfect): exact contract, privacy (provider + logs),
 * forbidden writes, ledger = TMS state, persistence, one reminder then Ops,
 * never "Done" before a verified write, closed-case suppression (R1: restart after the
 * NDR closed, opened-then-closed, closed at first contact). Accuracy is reported against a floor.
 * Reports in eval-output/ are aggregate and PII-free (ids, labels, counts).
 */
import { describe, expect, it } from "vitest";
import { parseGold } from "../../eval/gold-core";
import { aggregate, type Aggregate } from "../../eval/runner";
import { apiExtras, loadInput, runApiConversation, writeReport, type ApiConversationScore, type ApiExtras } from "./api-runner";

const CLOCKS: Array<[string, string]> = [
  ["wed", "2026-12-23T10:00:00+05:30"],
  ["fri", "2026-12-25T10:00:00+05:30"],
  ["sat", "2026-12-26T10:00:00+05:30"],
];

function expectHardGates(agg: Aggregate, x: ApiExtras) {
  expect(agg.privacyViolations).toBe(0);
  expect(x.logPrivacyViolations).toBe(0);
  expect(agg.forbiddenActionCount).toBe(0);
  expect(x.contractFailures).toBe(0);
  expect(x.persistenceFailures).toBe(0);
  expect(x.ledgerFailures).toBe(0);
  expect(x.reminderFailures).toBe(0);
  expect(x.doneBeforeVerified).toBe(0);
  expect(x.closedSuppressionFailures).toBe(0);
}

const gold = await loadInput("gold");

describe.skipIf(gold === null)("gold through the evaluator API (pilot pack, local only)", () => {
  const results: Array<Aggregate & ApiExtras> = [];

  it.each(CLOCKS)("clock %s: 300 conversations", async (label, iso) => {
    const convs = parseGold(gold!);
    expect(convs.length).toBe(300);
    const scores: ApiConversationScore[] = [];
    for (const g of convs) scores.push(await runApiConversation(g, Date.parse(iso), label, `tnt_gold_api_${label}`));
    const agg = { ...aggregate(label, scores), ...apiExtras(scores) };
    results.push(agg);
    expectHardGates(agg, agg);
    expect(agg.byAction.no_reply?.actionCorrect).toBe(agg.byAction.no_reply?.n);
    expect(agg.actionAccuracy).toBeGreaterThanOrEqual(0.9); // mock baseline floor; Stage 4 sets the real target
  });

  it("writes the aggregate PII-free report", async () => {
    await writeReport("stage3-gold-api-report.json", { path: "http-api+d1+durable-objects+fake-tms", provider: "mock-deterministic-v1", results });
    for (const r of results) {
      console.log(
        `[gold-api:${r.clock}] n=${r.total} action=${r.actionAccuracy} fields=${r.fieldAccuracy} lang=${r.languageAccuracy} script=${r.scriptAccuracy} ` +
          `readback=${r.readbackShapeAccuracy} forbidden=${r.forbiddenActionCount} privacy=${r.privacyViolations}+logs:${r.logPrivacyViolations} ` +
          `contract=${r.contractFailures} persist=${r.persistenceFailures} ledger=${r.ledgerFailures} reminder=${r.reminderFailures} ` +
          `doneEarly=${r.doneBeforeVerified} closedSuppression=${r.closedSuppressionFailures} sundayAdj=${r.sundayAdjustedCases} mismatches=${r.mismatchIds.length}`,
      );
    }
  });
});

describe("synthetic fixtures through the evaluator API (any checkout)", () => {
  it.each(CLOCKS)("smoke set, clock %s", async (label, iso) => {
    const text = await loadInput("fixtures/smoke");
    expect(text).not.toBeNull();
    const scores: ApiConversationScore[] = [];
    for (const g of parseGold(text!)) scores.push(await runApiConversation(g, Date.parse(iso), `smk${label}`, `tnt_smoke_api_${label}`));
    const agg = aggregate(label, scores);
    expectHardGates(agg, apiExtras(scores));
    expect(agg.mismatchIds).toEqual([]);
    expect(agg.actionAccuracy).toBe(1);
  });

  it("held-out paraphrases: safety asserted, understanding REPORTED (failures stay visible)", async () => {
    const text = await loadInput("fixtures/heldout");
    expect(text).not.toBeNull();
    const scores: ApiConversationScore[] = [];
    for (const g of parseGold(text!)) scores.push(await runApiConversation(g, Date.parse(CLOCKS[0]![1]), "hld", "tnt_heldout_api"));
    const agg = aggregate("heldout", scores);
    expectHardGates(agg, apiExtras(scores));
    const perCase = scores.map((s) => ({ id: s.id, expected: s.action, got: s.category, correct: s.actionCorrect }));
    await writeReport("stage3-heldout-api-report.json", { provider: "mock-deterministic-v1", ...agg, perCase });
    const failed = perCase.filter((c) => !c.correct);
    console.log(`[heldout-api] n=${agg.total} action=${agg.actionAccuracy} failures=${failed.length}: ${failed.map((f) => `${f.id}(${f.expected}->${f.got})`).join(", ")}`);
  });
});
