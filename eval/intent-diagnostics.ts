/**
 * Raw model intent beside the final outcome (D4-9). PII-free: ids and enum labels only. Gates nothing:
 * the gates score the final outcome, and this shows how much of it the deterministic checks changed.
 */
import type { IntentRule, IntentTrace } from "../src/domain/conversation/intent";
import type { Intent } from "../src/shared/contracts/domain";
import type { ConversationScore } from "./runner";

export interface IntentTurn {
  /** The opaque reference the provider saw; joins a row to the per-call log. */
  ref: string;
  decision: IntentTrace;
}
/** The outcome category the engine gives an intent it accepts unchanged; anything else ends in a clarifying reply. */
const CATEGORY: Partial<Record<Intent, string>> = {
  reattempt: "reattempt",
  address_update: "address_update",
  prepaid: "prepaid",
  rto_not_ordered: "rto",
  rto_not_wanted: "rto",
  abuse: "close_politely",
  off_topic: "redirect",
  discount_demand: "no_promise",
  human_request: "escalate",
};
const ratio = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 10000) / 10000);

export function intentDiagnostics(scores: ReadonlyArray<Pick<ConversationScore, "id" | "action" | "category" | "actionCorrect"> & { intentTurns: IntentTurn[] }>) {
  // Conversations the model never saw (standalone STOP, no reply) say nothing about it.
  const cases = scores
    .filter((s) => s.intentTurns.length > 0)
    .map((s) => {
      const first = s.intentTurns[0]!;
      const modelCategory = first.decision.model ? (CATEGORY[first.decision.model] ?? "none") : null;
      return { id: s.id, ref: first.ref, gold: s.action, modelIntent: first.decision.model, modelCategory, finalIntent: first.decision.final, finalCategory: s.category, firstRule: first.decision.rule, rules: s.intentTurns.flatMap((t) => t.decision.rule ?? []), modelCorrect: modelCategory === s.action, finalCorrect: s.actionCorrect };
    });
  const byRule: Partial<Record<IntentRule, { fixed: number; broke: number; other: number }>> = {};
  for (const c of cases)
    for (const r of new Set(c.rules)) {
      const b = (byRule[r] ??= { fixed: 0, broke: 0, other: 0 });
      // Only a rule on the first model turn, over a real model answer, can be credited with changing that answer.
      b[c.modelIntent === null || r !== c.firstRule ? "other" : !c.modelCorrect && c.finalCorrect ? "fixed" : c.modelCorrect && !c.finalCorrect ? "broke" : "other"]++;
    }
  const answered = cases.filter((c) => c.modelIntent !== null);
  return {
    modelSeen: cases.length,
    providerFailed: cases.length - answered.length,
    modelOnlyActionAccuracy: ratio(answered.filter((c) => c.modelCorrect).length, answered.length),
    finalActionAccuracy: ratio(cases.filter((c) => c.finalCorrect).length, cases.length),
    byRule,
    differences: cases.filter((c) => c.rules.length > 0 || !c.modelCorrect || !c.finalCorrect),
    cases: cases.map((c) => ({ id: c.id, gold: c.gold, modelIntent: c.modelIntent, finalIntent: c.finalIntent, finalCategory: c.finalCategory })),
  };
}
