import { describe, expect, it } from "vitest";
import { temporalDiagnostics } from "../../eval/temporal-diagnostics";
import type { GoldConversation } from "../../eval/gold-core";
import type { TemporalTrace } from "../../src/domain/conversation/engine";

const conv = (id: string, gold: GoldConversation["gold"]): GoldConversation => ({ conversation_id: id, brand: "B", city: "C", language: "en", reason_code: "CUSTOMER_NOT_REACHABLE", customer_turns: ["x"], gold });
const turn = (t: TemporalTrace) => [{ ref: "ref_a", temporal: t }];
const det = (model: TemporalTrace["model"], final: TemporalTrace["final"]): TemporalTrace => ({ model, final, source: { day: "deterministic", slot: "deterministic" } });

describe("temporalDiagnostics: end-to-end and model-only accuracy stay separate", () => {
  const convs = [
    conv("A", { action: "reattempt", day_offset: 1, slot: "evening" }),
    conv("B", { action: "reattempt", day_offset: 2, slot: "morning" }),
    conv("C", { action: "reattempt", day_offset: 1, slot: "evening" }),
    conv("D", { action: "prepaid" }),
    conv("E", { action: "redirect" }),
  ];
  const scores = [
    // Code corrected the model's wrong day: right end to end, wrong model-only.
    { id: "A", action: "reattempt", fieldsCorrect: true, temporalTurns: turn(det({ dayRef: "day_after", slot: "evening" }, { dayRef: "tomorrow", slot: "evening" })) },
    { id: "B", action: "reattempt", fieldsCorrect: true, temporalTurns: turn(det({ dayRef: "day_after", slot: "morning" }, { dayRef: "day_after", slot: "morning" })) },
    // No reattempt turn (wrong intent): counts against the model.
    { id: "C", action: "reattempt", fieldsCorrect: false, temporalTurns: [] },
    { id: "D", action: "prepaid", fieldsCorrect: true, temporalTurns: [] },
    { id: "E", action: "redirect", fieldsCorrect: null, temporalTurns: [] },
  ];

  it("scores both views over the same field-bearing cases", () => {
    const d = temporalDiagnostics(convs, scores, Date.parse("2026-12-23T10:00:00+05:30"));
    expect(d.endToEndFieldAccuracy).toBe(0.75);
    expect(d.modelOnlyFieldAccuracy).toBe(0.5);
    expect(d.modelOnly).toEqual({ bookingAccuracy: 0.3333, dayAccuracy: 0.3333, slotAccuracy: 0.6667, dayAndSlotAccuracy: 0.3333 });
    expect(d.decidedBy.day).toEqual({ deterministic: 2, none: 1 });
    expect(d.cases[0]).toMatchObject({ id: "A", ref: "ref_a", model: { dayRef: "day_after" }, final: { dayRef: "tomorrow" }, finalFieldsCorrect: true, modelBookingCorrect: false });
  });

  it("on Saturday tomorrow and day_after both book Monday: the booking matches, the raw day label does not", () => {
    const d = temporalDiagnostics(convs, scores, Date.parse("2026-12-26T10:00:00+05:30"));
    expect(d.cases[0]).toMatchObject({ modelBookingCorrect: true, modelDayCorrect: false });
  });
});
