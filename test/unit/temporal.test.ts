/**
 * D4-4 (revised): deterministic-first day/slot reading. Every message here is synthetic.
 * explicit -> the value wins over the model; ambiguous -> the engine asks; none -> the model may interpret.
 */
import { describe, expect, it } from "vitest";
import { classifySanitized } from "../../src/ai/mock-provider";
import { LlmGateway } from "../../src/ai/gateway";
import type { LlmProvider } from "../../src/ai/provider";
import { ConversationEngine, type EngineContext, type EngineState, type TurnResult } from "../../src/domain/conversation/engine";
import { readTemporal } from "../../src/domain/conversation/temporal";
import { ActionExecutor } from "../../src/domain/ledger/executor";
import { InMemoryActionLedger } from "../../src/domain/ledger/ledger";
import { InMemorySuppressionStore } from "../../src/domain/optout/scope";
import { FakeClock } from "../../src/domain/time/ist";
import { DEFAULT_BRAND_CONFIG } from "../../src/shared/contracts/brand";
import type { DayRef, Intent, Language } from "../../src/shared/contracts/domain";
import type { Slot } from "../../src/shared/contracts/tms";
import { FakeTms } from "../support/fake-tms";

const WED = Date.parse("2026-12-23T10:00:00+05:30");
const FRI = Date.parse("2026-12-25T10:00:00+05:30");
const SAT = Date.parse("2026-12-26T10:00:00+05:30");
/** "?" = ambiguous, null = nothing recognised. */
const read = (text: string, now = WED) => {
  const r = readTemporal(text, now);
  const show = (f: { kind: string; value?: string }) => (f.kind === "explicit" ? f.value : f.kind === "ambiguous" ? "?" : null);
  return [show(r.day), show(r.slot)];
};

describe("readTemporal: explicit expressions", () => {
  it.each([
    ["Please come tomorrow evening", "tomorrow", "evening"],
    ["today afternoon works", "today", "afternoon"],
    ["Day after tomorrow, morning please", "day_after", "morning"],
    ["day-after-tomorrow  evening", "day_after", "evening"],
    ["kal shaam ko bhej do", "tomorrow", "evening"],
    ["haan chahiye, parso dopahar mein aana", "day_after", "afternoon"],
    ["aaj sham tak", "today", "evening"],
    ["कल सुबह भेज दीजिए", "tomorrow", "morning"],
    ["परसों दोपहर को आइए", "day_after", "afternoon"],
    ["आज शाम तक", "today", "evening"],
    ["நாளை மாலை வாருங்கள்", "tomorrow", "evening"],
    ["நாளைக்கு காலையில் வாங்க", "tomorrow", "morning"],
    ["நாளை மறுநாள் மதியம்", "day_after", "afternoon"],
    ["நாளைக்கு மறுநாள் மாலை", "day_after", "evening"],
    ["நாளை மறுதினம் காலை", "day_after", "morning"],
    ["இன்று மாலை", "today", "evening"],
  ])("%s", (t, d, s) => expect(read(t)).toEqual([d, s]));

  it("knows every word the deterministic baseline knows", () => {
    for (const w of ["day after tomorrow", "parso", "parson", "परसों", "நாளை மறுநாள்", "tomorrow", "kal", "कल", "நாளை", "today", "aaj", "आज", "இன்று"])
      expect(read(w)[0], w).toBe(classifySanitized(w).dayRef);
    for (const w of ["morning", "subah", "सुबह", "காலை", "afternoon", "dopahar", "दोपहर", "மதியம்", "evening", "shaam", "sham", "शाम", "மாலை"])
      expect(read(w)[1], w).toBe(classifySanitized(w).slot);
  });

  it.each([
    // An apology or a refusal in another clause says nothing about the requested day.
    ["ghar par nahi tha, kal shaam ko bhej do", "tomorrow", "evening"],
    ["माफ़ कीजिए, घर पर नहीं था। कल शाम को आइए", "tomorrow", "evening"],
    ["Sorry, I was not home. Come tomorrow evening", "tomorrow", "evening"],
    ["tomorrow evening, no problem", "tomorrow", "evening"],
    ["Actually, tomorrow evening", "tomorrow", "evening"],
    ["Tomorrow evening. No need to call", "tomorrow", "evening"],
    ["Tomorrow evening, sorry", "tomorrow", "evening"],
    ["Can you deliver tomorrow evening instead?", "tomorrow", "evening"],
    ["Tomorrow evening, I actually need it urgently", "tomorrow", "evening"],
    ["Can't you come tomorrow morning?", "tomorrow", "morning"],
    ["Don't forget to come tomorrow evening", "tomorrow", "evening"],
    ["Please send the parcel kal shaam", "tomorrow", "evening"],
    ["tomorrow evening, 2nd floor", "tomorrow", "evening"],
    ["tomorrow morning 11 am to 12 pm", "tomorrow", "morning"],
    ["tomorrow afternoon around 12 noon", "tomorrow", "afternoon"],
    // Greetings are not time slots.
    ["good morning, please bring it tomorrow evening", "tomorrow", "evening"],
    ["காலை வணக்கம், நாளை மாலை வாருங்கள்", "tomorrow", "evening"],
    // Consistent detail does not make it ambiguous.
    ["tomorrow evening at 5 pm", "tomorrow", "evening"],
    ["tomorrow, Thursday, evening", "tomorrow", "evening"],
  ])("other clauses, greetings and consistent details do not interfere: %s", (t, d, s) => expect(read(t)).toEqual([d, s]));
});

describe("readTemporal: ambiguous expressions are never resolved", () => {
  it.each([
    // alternatives
    ["today or tomorrow evening", "?", "evening"],
    ["aaj ya kal shaam", "?", "evening"],
    ["आज या कल शाम", "?", "evening"],
    ["இன்றும் நாளையும் மாலை", "?", "evening"],
    ["kal subah ya shaam", "tomorrow", "?"],
    ["tomorrow morning or evening", "tomorrow", "?"],
    ["कल सुबह या शाम", "tomorrow", "?"],
    ["நாளை காலை அல்லது மாலை", "tomorrow", "?"],
    // negation
    ["not tomorrow", "?", null],
    ["tomorrow is not possible", "?", null],
    ["don't come today", "?", null],
    ["kal mat aana", "?", null],
    ["aaj nahi, kal shaam ko", "?", "evening"],
    ["कल नहीं", "?", null],
    ["நாளை வேண்டாம்", "?", null],
    ["tomorrow, but not in the morning", "tomorrow", "?"],
    // corrections
    ["tomorrow, no, day after tomorrow", "?", null],
    ["tomorrow, no, the day after", "?", null],
    ["kal, nahi, parso shaam", "?", "evening"],
    ["कल, नहीं, परसों शाम", "?", "evening"],
    ["tomorrow, actually next week", "?", null],
    ["tomorrow morning, actually evening", "tomorrow", "?"],
    ["tomorrow, no wait", "?", null],
    ["tomorrow, make it 2 days later", "?", null],
    // unavailable, not a request
    ["I am busy tomorrow, any other time in the evening", "?", "evening"],
    ["I will be out of town tomorrow evening, please redeliver", "?", "?"],
    ["tomorrow doesn't work for me", "?", null],
    ["I wouldn’t be there tomorrow", "?", null],
    ["unable to receive tomorrow", "?", null],
    ["avoid morning, come tomorrow", "tomorrow", "?"],
    ["any day but tomorrow", "?", null],
    ["anything other than tomorrow", "?", null],
    ["kal main bahar hu", "?", null],
    ["कल मैं बाहर हूँ", "?", null],
    ["நாளை முடியல", "?", null],
    // a report, not a request
    ["I was home today morning, please redeliver", "?", "?"],
    ["no one came today evening, please redeliver", "?", "?"],
    ["Yesterday evening nobody came, please redeliver", null, "?"],
    // open-ended
    ["any time after tomorrow", "?", null],
    ["any day except tomorrow", "?", null],
    ["2 days after today", "?", null],
    ["a week from tomorrow", "?", null],
    ["kal ke baad", "?", null],
    ["कल के बाद", "?", null],
    ["tomorrow after morning", "tomorrow", "?"],
    // kal / parso in the past
    ["kal aaye the par ghar pe koi nahi tha", "?", null],
    ["parso call kiya tha", "?", null],
    ["कल कोई आया था", "?", null],
    // contradictions
    ["tomorrow morning at 6 pm", "tomorrow", "?"],
    ["tomorrow, Monday", "?", null],
    ["tomorrow, 5 January", "?", null],
    ["tonight or tomorrow", "?", null],
    ["tomorrow evening or night", "tomorrow", "?"],
  ])("%s", (t, d, s) => expect(read(t)).toEqual([d, s]));

  it("a weekday next to a day word must match the IST calendar", () => {
    expect(read("tomorrow, Saturday", FRI)[0]).toBe("tomorrow");
    expect(read("tomorrow, Saturday", WED)[0]).toBe("?");
    expect(read("कल, रविवार", SAT)[0]).toBe("tomorrow");
  });
});

describe("readTemporal: unrecognised expressions are left to the model", () => {
  it.each(["the next day around 5 pm", "2 din baad", "tmrw", "on Monday", "please redeliver", "आजकल घर पर हूँ", "डिब्बा निकल गया", "பூமாலை", "⟦LINE1_1⟧", "tomorrowland", ""])("%s", (t) =>
    expect(read(t)).toEqual([null, null]),
  );
});

// ---------------------------------------------------------------- engine

class StubProvider implements LlmProvider {
  readonly name = "stub";
  readonly model = "stub";
  next: { intent: Intent; dayRef: DayRef | null; slot: Slot | null } | "fail" = "fail";
  async propose() {
    if (this.next === "fail") throw new Error("down");
    return { proposal: { ...this.next, language: "en", script: "latin", fieldRefs: null, confidence: 0.9 }, usage: { inputTokens: 0, outputTokens: 0 } };
  }
}

function rig(start = WED) {
  const clock = new FakeClock(start);
  const tms = new FakeTms(clock);
  const stub = new StubProvider();
  const engine = new ConversationEngine({ gateway: new LlmGateway(stub), executor: new ActionExecutor(tms, new InMemoryActionLedger(), clock), tms, suppression: new InMemorySuppressionStore(), clock, config: DEFAULT_BRAND_CONFIG });
  const ctx = (lang: Language = "en"): EngineContext => ({
    conversationRef: "c", tenantId: "t", tenantKind: "production", evalApiEnabled: false, brandId: "b", brandName: "Acme", shipmentId: "s", awb: "A", caseId: null, reasonCode: "CUSTOMER_NOT_REACHABLE",
    customer: { name: "Synthetic Person", phone: "9000000001", address: { line1: "Synthetic House 1", landmark: "Test Landmark", city: "Testpur", pincode: "999001" } },
    contactHmac: "a".repeat(64), preferredLanguage: lang,
  });
  tms.seed("A");
  let state: EngineState | null = null;
  const say = async (text: string, model: StubProvider["next"], lang: Language = "en"): Promise<TurnResult> => {
    state ??= (await engine.open(ctx(lang))).state;
    stub.next = model;
    const r = await engine.handle(ctx(lang), state, text);
    state = r.state;
    return r;
  };
  return { tms, say };
}
const re = (dayRef: DayRef | null, slot: Slot | null) => ({ intent: "reattempt" as const, dayRef, slot });

describe("engine: deterministic-first resolution (D4-4)", () => {
  it("the model cannot override explicit words; the write still needs the customer's yes", async () => {
    const { tms, say } = rig();
    const a = await say("please come tomorrow evening", re("day_after", "morning"));
    expect(a.state.pending?.payload).toMatchObject({ date: "2026-12-24", slot: "evening" });
    expect(a.trace.temporal).toEqual({ model: { dayRef: "day_after", slot: "morning" }, final: { dayRef: "tomorrow", slot: "evening" }, source: { day: "deterministic", slot: "deterministic" } });
    expect(tms.appliedWrites).toHaveLength(0);
    await say("Yes, correct", "fail");
    expect(tms.shipments.get("A")!.next_attempt).toEqual({ date: "2026-12-24", slot: "evening" });
  });

  it("each field resolves on its own; the model interprets what the rules do not recognise", async () => {
    const a = await rig().say("the next day around 5 pm", re("tomorrow", "evening"));
    expect(a.trace.temporal?.source).toEqual({ day: "model", slot: "model" });
    expect(a.state.pending?.payload).toMatchObject({ date: "2026-12-24", slot: "evening" });
    const b = await rig().say("tomorrow around 5 pm", re("today", "evening"));
    expect(b.trace.temporal).toMatchObject({ final: { dayRef: "tomorrow", slot: "evening" }, source: { day: "deterministic", slot: "model" } });
  });

  it("an ambiguous day asks for the day, ignores the model's guess and keeps the clear slot", async () => {
    const { tms, say } = rig();
    const a = await say("today or tomorrow evening", re("tomorrow", "evening"));
    expect(a.messages).toHaveLength(1);
    expect(a.messages[0]).toMatch(/Which day/);
    expect(a.state.pending).toBeNull();
    expect(a.trace.temporal?.source).toEqual({ day: "clarify", slot: "deterministic" });
    const b = await say("tomorrow", re("today", "morning"));
    expect(b.state.pending?.payload).toMatchObject({ date: "2026-12-24", slot: "evening" });
    expect(tms.appliedWrites).toHaveLength(0);
  });

  it("bare answers always finish, even if the model invents the other field every time", async () => {
    const { say } = rig();
    await say("today or tomorrow, morning or evening", re("today", "morning"));
    expect((await say("tomorrow", re("day_after", null))).messages[0]).toMatch(/Which time/);
    const b = await say("evening please", re("today", "morning"));
    expect(b.state.pending?.payload).toMatchObject({ date: "2026-12-24", slot: "evening" });
  });

  it("conflicting slots ask for the time", async () => {
    const a = await rig().say("kal subah ya shaam", re("tomorrow", "morning"), "hinglish");
    expect(a.messages[0]).toMatch(/Kaunsa time/);
    expect(a.state.partialReattempt).toEqual({ dayRef: "tomorrow", slot: null });
  });

  it("an earlier day is dropped when a later turn makes it ambiguous", async () => {
    const { say } = rig();
    await say("tomorrow", re("tomorrow", null));
    const b = await say("evening, not tomorrow", re("tomorrow", "evening"));
    expect(b.messages[0]).toMatch(/Which day/);
    expect(b.state.partialReattempt).toEqual({ dayRef: null, slot: "evening" });
  });

  it("an earlier day is carried forward; if this turn seems to name another day the engine asks, never picks", async () => {
    const { say } = rig();
    await say("tomorrow", re("tomorrow", null));
    const b = await say("evening", re("unspecified", "evening"));
    expect(b.trace.temporal?.source.day).toBe("carried");
    expect(b.state.pending?.payload).toMatchObject({ date: "2026-12-24", slot: "evening" });
    const y = rig();
    await y.say("today", re("today", null));
    const c = await y.say("sorry tmrw evening", re("tomorrow", "evening"));
    expect(c.trace.temporal?.source).toEqual({ day: "clarify", slot: "deterministic" });
    expect(c.state.pending).toBeNull();
    const x = rig();
    await x.say("tomorrow", re("tomorrow", null));
    expect((await x.say("Monday evening instead", re("unspecified", "evening"))).messages[0]).toMatch(/Which day/);
  });

  it("an ambiguous change replaces a pending readback; a later bare yes writes nothing", async () => {
    const { tms, say } = rig();
    await say("tomorrow evening", re("tomorrow", "evening"));
    await say("not tomorrow", re("tomorrow", "evening"));
    await say("yes", { intent: "confirm_yes", dayRef: null, slot: null });
    expect(tms.appliedWrites).toHaveLength(0);
  });

  it("when the provider fails, ambiguity still asks and clear words still work", async () => {
    const f = await rig().say("today or tomorrow evening", "fail");
    expect(f.messages[0]).toMatch(/Which day/);
    expect(f.trace.temporal?.model).toBeNull();
    expect((await rig().say("tomorrow evening", "fail")).state.pending?.payload).toMatchObject({ date: "2026-12-24", slot: "evening" });
  });

  it("a day word alone never creates a reattempt: intent stays the model's", async () => {
    const a = await rig().say("what is the cricket score today", { intent: "off_topic", dayRef: null, slot: null });
    expect(a.trace).toMatchObject({ intent: "off_topic", category: "redirect" });
    expect(a.trace.temporal).toBeUndefined();
  });

  it("Sunday is still never booked: the change is read back, then written on yes", async () => {
    const { tms, say } = rig(SAT);
    const a = await say("कल शाम को भेज दीजिए", re("day_after", "evening"), "hi");
    expect(a.state.pending?.payload).toMatchObject({ date: "2026-12-28", slot: "evening" });
    expect(a.messages[0]).toMatch(/रविवार/);
    expect(tms.appliedWrites).toHaveLength(0);
    await say("हाँ, सही है", "fail", "hi");
    expect(tms.shipments.get("A")!.next_attempt).toEqual({ date: "2026-12-28", slot: "evening" });
  });
});
