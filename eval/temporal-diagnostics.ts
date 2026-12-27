/**
 * Day/slot diagnostics for the real-model evaluation (D4-4, revised). PII-free: ids and enum labels only.
 *
 * The gate (`fieldAccuracy`) is END-TO-END: what was finally booked, whoever decided it. Since explicit
 * words are now resolved by code, that number says little about the model. This reports the MODEL-ONLY
 * view beside it: what would have been booked from the model's raw day and slot. It gates nothing.
 */
import { planReattemptDate } from "../src/domain/policy/reattempt";
import type { TemporalSource, TemporalTrace } from "../src/domain/conversation/engine";
import type { DayRef } from "../src/shared/contracts/domain";
import { normalizeReattempt, type GoldConversation } from "./gold-core";
import type { ConversationScore } from "./runner";

export interface TemporalTurn {
  /** The opaque reference the provider saw; joins a row to the per-call log. */
  ref: string;
  temporal: TemporalTrace;
}
type Scored = Pick<ConversationScore, "id" | "action" | "fieldsCorrect"> & { temporalTurns: TemporalTurn[] };

const DAY_BY_OFFSET: Record<number, DayRef> = { 0: "today", 1: "tomorrow", 2: "day_after" };
const ratio = (n: number, d: number) => (d === 0 ? null : Math.round((n / d) * 10000) / 10000);

export function temporalDiagnostics(convs: readonly GoldConversation[], scores: readonly Scored[], startMs: number) {
  const byId = new Map(convs.map((c) => [c.conversation_id, c]));
  const cases = scores
    .filter((s) => s.action === "reattempt")
    .map((s) => {
      const g = byId.get(s.id)!.gold;
      const gold = { dayRef: DAY_BY_OFFSET[g.day_offset!] ?? null, slot: g.slot ?? null };
      // The data turn. No reattempt turn at all (wrong intent, provider error) counts against the model.
      const first = s.temporalTurns[0]?.temporal;
      const model = first?.model ?? { dayRef: null, slot: null };
      // Who first settled the value that was used: a later turn only carries it.
      const decided = (k: "day" | "slot"): TemporalSource => s.temporalTurns.map((t) => t.temporal.source[k]).filter((x) => x !== "carried" && x !== "none").at(-1) ?? "none";
      const last = s.temporalTurns.at(-1)?.temporal;
      const modelDate = model.dayRef ? planReattemptDate(model.dayRef, startMs).proposed : null;
      return {
        id: s.id,
        ref: s.temporalTurns[0]?.ref ?? null,
        gold,
        model,
        /** false: no reattempt turn, or the provider failed; the model gave no day or slot to score. */
        modelAnswered: !!first?.model,
        final: last?.final ?? { dayRef: null, slot: null },
        source: { day: decided("day"), slot: decided("slot") },
        turns: s.temporalTurns.map((t) => t.temporal),
        finalFieldsCorrect: s.fieldsCorrect === true,
        modelDayCorrect: gold.dayRef !== null && model.dayRef === gold.dayRef,
        modelSlotCorrect: gold.slot !== null && model.slot === gold.slot,
        /** Same yardstick as the gate: the date after Sunday handling, and the slot. */
        modelBookingCorrect: modelDate !== null && modelDate === normalizeReattempt(g.day_offset!, startMs).expectedDate && model.slot === gold.slot,
      };
    });
  const count = (f: (c: (typeof cases)[number]) => boolean) => cases.filter(f).length;
  const sources = (k: "day" | "slot") => {
    const out: Partial<Record<TemporalSource, number>> = {};
    for (const c of cases) out[c.source[k]] = (out[c.source[k]] ?? 0) + 1;
    return out;
  };
  const scored = scores.filter((s) => s.fieldsCorrect !== null);
  const otherCorrect = scored.filter((s) => s.action !== "reattempt" && s.fieldsCorrect).length;
  return {
    endToEndFieldAccuracy: ratio(scored.filter((s) => s.fieldsCorrect).length, scored.length),
    /** The same cases and formula, with every reattempt scored from the model's raw day and slot. */
    modelOnlyFieldAccuracy: ratio(otherCorrect + count((c) => c.modelBookingCorrect), scored.length),
    reattempts: cases.length,
    finalReattemptAccuracy: ratio(count((c) => c.finalFieldsCorrect), cases.length),
    modelOnly: {
      bookingAccuracy: ratio(count((c) => c.modelBookingCorrect), cases.length),
      dayAccuracy: ratio(count((c) => c.modelDayCorrect), cases.length),
      slotAccuracy: ratio(count((c) => c.modelSlotCorrect), cases.length),
      dayAndSlotAccuracy: ratio(count((c) => c.modelDayCorrect && c.modelSlotCorrect), cases.length),
    },
    decidedBy: { day: sources("day"), slot: sources("slot") },
    cases,
  };
}
