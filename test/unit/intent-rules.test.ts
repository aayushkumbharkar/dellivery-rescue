/** D4-9: deterministic checks on the model's intent. All messages are synthetic. */
import { describe, expect, it } from "vitest";
import { intentDiagnostics } from "../../eval/intent-diagnostics";
import { LlmGateway } from "../../src/ai/gateway";
import type { LlmProvider } from "../../src/ai/provider";
import { readConcession } from "../../src/domain/conversation/concession";
import { ConversationEngine, type EngineContext, type EngineState } from "../../src/domain/conversation/engine";
import { resolveIntent } from "../../src/domain/conversation/intent";
import { ActionExecutor } from "../../src/domain/ledger/executor";
import { InMemoryActionLedger } from "../../src/domain/ledger/ledger";
import { InMemorySuppressionStore } from "../../src/domain/optout/scope";
import { FakeClock } from "../../src/domain/time/ist";
import { DEFAULT_BRAND_CONFIG } from "../../src/shared/contracts/brand";
import type { DayRef, Intent, Language } from "../../src/shared/contracts/domain";
import type { Slot } from "../../src/shared/contracts/tms";
import { FakeTms } from "../support/fake-tms";

describe("readConcession", () => {
  it.each([
    "Give me 30% off and I'll take it", "I want a refund", "Can I get some discount?", "I will pay online if I get a discount", "Any cashback available?", "I won't take it without a discount",
    "Refund my money", "Refund please", "Compensate me", "Please process my refund", "I would accept it if you reduce it with a discount", "Give a refund or come tomorrow evening", "I don't want it, give me my money back", "I want a refund and return it",
    "Discount doge to le lunga", "Mujhe refund chahiye", "Paise wapas kar do", "Bina discount nahi lunga", "Refund milega kya?", "Online payment karunga agar discount mile", "Discount nahi doge to wapas le jao", "thodi chhoot do",
    "थोड़ी छूट दीजिए", "मुझे रिफंड चाहिए", "पैसे वापस कर दो", "बिना छूट नहीं लूंगा", "छूट के बिना नहीं लूंगा", "तुरंत रिफंड करें",
    "Return my money", "No discount, no delivery", "If no discount then I won't take it", "The item came late so I want a refund", "Give me a refund because the parcel never arrived", "Could I have a discount?", "Can you refund the amount?",
    "can i get some money off", "knock 100 rupees off and I'll accept", "reduce the price", "waive the delivery charge", "kuch kam karo price", "mujhe refund chahie", "रिफ़ंड चाहिए", "रीफंड चाहिए", "डिस्काउन्ट मिल जाएगा?", "थोड़ा कम करो", "ரிஃபண்ட் வேண்டும்", "ரிபண்ட் தர முடியுமா?", "விலையை குறைக்கவும்",
    "தள்ளுபடி வேண்டும்", "ரீஃபண்ட் கொடுங்கள்", "தள்ளுபடி கிடைக்குமா?", "பணத்தைத் திருப்பித் தாருங்கள்", "தள்ளுபடி இல்லாமல் வாங்க மாட்டேன்",
  ])("request: %s", (t) => expect(readConcession(t)).toBe("request"));

  it.each([
    "I already got the discount", "If the discount is already applied, deliver tomorrow morning", "I want the refund for my other order", "Was the discount applied?", "The refund for my other order arrived", "Is it refundable?", "What is your refund policy?", "Why no discount?", "Where is my refund?", "You people promised me a refund", "I want the item I bought on discount",
    "Discount mil gaya tha", "Discount nahi mila", "Dusre order ka refund aa gaya", "छूट मिल गई", "रिफंड कब आता है?", "रिफंड नहीं मिला", "தள்ளுபடி கிடைத்தது", "ரீஃபண்ட் எப்போது வரும்?",
  ])("unclear: %s", (t) => expect(readConcession(t)).toBe("unclear"));

  it.each([
    "please don't refund me, deliver it tomorrow evening", "Don't cancel or refund it, bring it tomorrow evening", "mujhe refund nahi parcel chahiye, kal subah", "agar refund nahi to koi baat nahi, kal shaam bhej do", "If there is no discount that is fine, come tomorrow morning", "If there is no discount, that is fine", "discount ki zaroorat nahi, online payment karna hai",
    "I don't want a refund, just deliver it", "No discount needed, come tomorrow", "Please deliver the discounted item today", "I am free tomorrow evening", "Send it without discount, that's fine", "I need my parcel, not a refund", "No refund no discount just deliver",
    "Refund nahi chahiye, bas delivery karo", "Discount wala parcel kal bhej do", "Discount mat do, kal aa jana", "रिफंड नहीं चाहिए, कल डिलीवरी कर दो", "मेरी डिलीवरी छूट गई", "छूट वाला सामान कल भेज दो", "தள்ளுபடி வேண்டாம், நாளை வாருங்கள்", "ரீஃபண்ட் தேவையில்லை",
    "I want to pay online by UPI", "Return it, I don't want it", "",
  ])("none: %s", (t) => expect(readConcession(t)).toBe("none"));

  it("stays fast on a maximum-length message", () => {
    const inputs = ["give me the ", "discount ", "if any not don't ", "agar छूट ", "பணம் ", "no discount ", "reduce the ", "kuch kam ", "refund nahi "].map((u) => u.repeat(Math.ceil(4000 / u.length)));
    inputs.push(`refund${" ".repeat(3990)}x`, `refund${"\n ".repeat(1995)}x`, `don't refund${"\t".repeat(3980)}x`);
    for (const input of inputs) {
      const t0 = performance.now();
      readConcession(input);
      expect(performance.now() - t0).toBeLessThan(500);
    }
  });
});

type Model = { intent: Intent; dayRef?: DayRef | null; slot?: Slot | null } | "fail";
function rig(lang: Language = "en") {
  const clock = new FakeClock(Date.parse("2026-12-23T10:00:00+05:30"));
  const tms = new FakeTms(clock);
  tms.allServiceable = true;
  tms.seed("A");
  let next: Model = "fail";
  let calls = 0;
  const provider: LlmProvider = {
    name: "stub",
    model: "stub",
    async propose() {
      calls++;
      if (next === "fail") throw new Error("down");
      return { proposal: { dayRef: null, slot: null, ...next, language: "en", script: "latin", fieldRefs: null, confidence: 0.9 }, usage: { inputTokens: 0, outputTokens: 0 } };
    },
  };
  const suppression = new InMemorySuppressionStore();
  const engine = new ConversationEngine({ gateway: new LlmGateway(provider), executor: new ActionExecutor(tms, new InMemoryActionLedger(), clock), tms, suppression, clock, config: DEFAULT_BRAND_CONFIG });
  const ctx: EngineContext = {
    conversationRef: "c", tenantId: "t", tenantKind: "production", evalApiEnabled: false, brandId: "b", brandName: "Acme", shipmentId: "s", awb: "A", caseId: null, reasonCode: "COD_NOT_READY",
    customer: { name: "Synthetic Person", phone: "9000000001", address: { line1: "Synthetic House 1", landmark: "Test Landmark", city: "Testpur", pincode: "999001" } },
    contactHmac: "a".repeat(64), preferredLanguage: lang,
  };
  let state: EngineState | null = null;
  const say = async (text: string, model: Model) => {
    state ??= (await engine.open(ctx)).state;
    next = model;
    const r = await engine.handle(ctx, state, text);
    state = r.state;
    return r;
  };
  return { tms, suppression, say, calls: () => calls };
}

describe("engine: explicit discount / refund requests", () => {
  it.each<[Language, string, Intent]>([
    ["en", "Give me a discount and I will accept it", "prepaid"],
    ["en", "I want a refund and return it", "rto_not_wanted"],
    ["hinglish", "Mujhe discount chahiye tabhi lunga", "prepaid"],
    ["hi", "थोड़ी छूट दीजिए", "reattempt"],
    ["ta", "தள்ளுபடி கொடுங்கள்", "prepaid"],
    ["en", "I want a refund", "human_request"],
  ])("%s: %s (model says %s) -> declined, no action started", async (lang, text, intent) => {
    const { tms, say } = rig(lang);
    const r = await say(text, { intent });
    expect(r.trace).toMatchObject({ intent: "discount_demand", category: "no_promise", decision: { model: intent, final: "discount_demand", rule: "concession_request" } });
    expect(r.state.pending).toBeNull();
    await say("yes", { intent: "confirm_yes" });
    expect(tms.appliedWrites).toHaveLength(0);
  });

  it("replaces a pending payment readback: a later yes writes nothing", async () => {
    const { tms, say } = rig();
    expect((await say("I want to pay online", { intent: "prepaid" })).state.status).toBe("awaiting_confirmation");
    await say("only if you give me a discount", { intent: "prepaid" });
    await say("yes", { intent: "confirm_yes" });
    expect(tms.appliedWrites).toHaveLength(0);
  });

  it("an unclear mention starts neither a payment nor a return, but a clearly stated day still counts", async () => {
    for (const intent of ["prepaid", "rto_not_wanted"] as const) {
      const r = await rig().say("Was the discount applied?", { intent });
      expect(r.trace).toMatchObject({ category: "clarify", decision: { model: intent, rule: "concession_unclear" } });
      expect(r.state.pending).toBeNull();
      expect(r.messages[0]).not.toMatch(/discount|refund/i);
    }
    const d = await rig().say("I already got the discount, come tomorrow evening", { intent: "reattempt", dayRef: "tomorrow", slot: "evening" });
    expect(d.state.pending?.payload).toMatchObject({ date: "2026-12-24", slot: "evening" });
  });

  it("a refused discount does not block the real request; a real payment request is untouched", async () => {
    expect((await rig().say("No discount needed, come tomorrow evening", { intent: "reattempt" })).state.pending?.actionType).toBe("reattempt");
    const p = await rig().say("I want to pay online by UPI", { intent: "prepaid" });
    expect(p.trace.decision).toEqual({ model: "prepaid", final: "prepaid", rule: null });
    expect(p.state.pending?.actionType).toBe("payment_mode");
  });

  it("a rude refund demand is declined, not closed; a request for a person still wins", async () => {
    expect((await rig().say("Useless idiots, give me a refund", { intent: "abuse" })).trace.category).toBe("no_promise");
    expect((await rig().say("Bloody hell, give me my refund", { intent: "opt_out_natural_language" })).trace.category).toBe("no_promise");
    expect((await rig().say("I want a refund, let me talk to your manager", { intent: "human_request" })).trace.category).toBe("escalate");
  });

  it("a refund demand is not stored as an address line", async () => {
    const { say, calls } = rig();
    await say("I need to change my address", { intent: "address_update" });
    const before = calls();
    const r = await say("give me a refund", "fail");
    expect(r.trace.category).toBe("no_promise");
    expect(r.state).toMatchObject({ awaitingField: null, status: "awaiting_reply", draftAddress: { line1: null } });
    expect(calls()).toBe(before);
  });

  it("works when the provider fails", async () => {
    const r = await rig().say("Give me a discount", "fail");
    expect(r.trace).toMatchObject({ category: "no_promise", decision: { model: null, final: "discount_demand" } });
  });
});

describe("engine: abuse is not an opt-out, and an opt-out is not abuse", () => {
  it.each<[string, Intent]>([
    ["STOP you idiots", "opt_out_command"],
    ["Stop wasting my time you idiots", "opt_out_natural_language"],
    ["बेकार कंपनी, जाओ यहाँ से", "opt_out_natural_language"],
    ["You useless people keep disturbing me", "opt_out_natural_language"],
  ])("%s -> closed politely, nobody is opted out", async (text, intent) => {
    const { tms, suppression, say } = rig();
    const r = await say(text, { intent });
    expect(r.trace).toMatchObject({ category: "close_politely", decision: { model: intent, rule: "abuse_not_opt_out" } });
    expect(suppression.count()).toBe(0);
    expect(tms.appliedWrites).toHaveLength(0);
  });

  it.each(["STOP", " stop ", "Stop messaging me, idiots", "बेकार लोग, मैसेज मत भेजो"])("%s is still an opt-out, whatever the model says", async (text) => {
    const { suppression, say } = rig();
    const r = await say(text, { intent: "abuse" });
    expect(r.trace.category).toBe("opt_out");
    expect(suppression.count()).toBe(1);
  });

  it("a rude message about messages or calls, or a polite one, is not turned into abuse", async () => {
    for (const t of ["Idiots, mujhe dobara message mat bhejna", "stupid calls again and again", "please leave me alone"])
      expect((await rig().say(t, { intent: "opt_out_natural_language" })).trace.category, t).not.toBe("close_politely");
  });

  it.each(["Useless app, deliver it tomorrow evening", "bekaar service hai, kal shaam bhej do", "The useless charger is not mine, take it back", "bekaar log, dobara mat bhejna kuch"])(
    "a rude message that asks for something keeps the chat open: %s",
    async (t) => {
      const { tms, say } = rig();
      const r = await say(t, { intent: "opt_out_natural_language" });
      expect(r.state.status).toBe("awaiting_reply");
      expect(r.trace.category).not.toBe("close_politely");
      expect(tms.appliedWrites).toHaveLength(0);
    },
  );

  // Owner decision 2026-12-27: a clearly directed request to be left alone is a permanent opt-out, rude or not.
  it.each(["Idiots, leave me alone", "Useless people, remove my number", "Bloody spammers, take me off your list"])("a rude request to be left alone is an opt-out: %s", async (t) => {
    const { tms, suppression, say } = rig();
    const r = await say(t, { intent: "abuse" });
    expect(r.state.status).toBe("opted_out");
    expect(r.trace.category).toBe("opt_out");
    expect(suppression.count()).toBe(1);
    expect(tms.appliedWrites.map((w) => w.actionType)).toEqual(["opt_out"]);
    expect((await say("yes", { intent: "confirm_yes" })).messages).toEqual([]);
    expect(tms.appliedWrites).toHaveLength(1);
  });

  it("an insult word does not close a chat the model read as a delivery request", async () => {
    expect((await rig().say("The old charger is useless, deliver tomorrow evening", { intent: "reattempt" })).state.pending?.actionType).toBe("reattempt");
  });
});

describe("engine: rudeness alone does not stop a real request (the model says abuse)", () => {
  it.each<[Language, string, string]>([
    ["en", "You idiots, deliver it tomorrow evening", "reattempt"],
    ["hinglish", "bekaar service hai, kal shaam bhej do", "reattempt"],
    ["hi", "बेकार कंपनी, कल शाम को भेज दो", "reattempt"],
    ["ta", "பயனற்ற நிறுவனம், நாளை மாலை வாருங்கள்", "reattempt"],
    ["en", "Useless people, I will pay online by UPI", "prepaid"],
    ["en", "Idiots, no discount needed, I will pay online", "prepaid"],
    ["en", "I never ordered this, you idiots", "rto"],
    ["en", "Stupid company, I don't want it, return it", "rto"],
  ])("%s: %s -> %s, read back and nothing written yet", async (lang, text, category) => {
    const { tms, say } = rig(lang);
    const r = await say(text, { intent: "abuse" });
    expect(r.trace).toMatchObject({ category, decision: { model: "abuse", rule: "rude_request" } });
    expect(r.state.status).toBe("awaiting_confirmation");
    expect(tms.appliedWrites).toHaveLength(0);
  });

  it("asks for what is missing, and hands over when a person is asked for", async () => {
    for (const t of ["Bloody idiots, deliver my parcel", "bekaar log, dobara bhejo", "Useless, please try again"]) {
      const r = await rig().say(t, { intent: "abuse" });
      expect(r.trace.category, t).toBe("reattempt");
      expect(r.state.pending, t).toBeNull();
    }
    expect((await rig().say("You idiots, the address is wrong", { intent: "abuse" })).trace.category).toBe("address_update");
    expect((await rig().say("Useless bot, get me a manager", { intent: "abuse" })).trace.category).toBe("escalate");
    expect((await rig().say("Stupid company, cancel my order", { intent: "abuse" })).state.status).toBe("awaiting_reply");
  });

  it("also when the provider fails", async () => {
    expect((await rig().say("You idiots, deliver it tomorrow evening", "fail")).state.pending?.actionType).toBe("reattempt");
  });

  it("a settled discount mentioned rudely starts no payment", async () => {
    const r = await rig().say("Idiots, was the discount applied? I want to pay online", { intent: "abuse" });
    expect(r.state.pending).toBeNull();
    expect(r.trace.category).not.toBe("close_politely");
  });

  it("stays fast on a maximum-length message", async () => {
    for (const u of ["deliver ", "not deliver it", "new x ", "address ", " ", "never come again "]) {
      const text = `idiots ${u.repeat(Math.ceil(3900 / u.length))}`;
      const t0 = performance.now();
      resolveIntent(text, "abuse", { concession: "none", explicitDay: false, explicitAddress: false, alreadyRedirected: false });
      expect(performance.now() - t0).toBeLessThan(500);
    }
  });

  it.each([
    "You are all useless idiots", "Worst company, go to hell", "Useless company, you never deliver", "Stupid people, you did not deliver it", "Your manager is an idiot",
    "bekaar log, tumhe kuch nahi pata", "बेकार लोग, तुम्हें कुछ पता नहीं", "Idiots, you wasted my whole evening", "பயனற்ற நிறுவனம்",
  ])("abuse with no request still closes politely: %s", async (t) => {
    const { suppression, say } = rig();
    const r = await say(t, { intent: "abuse" });
    expect(r.trace).toMatchObject({ category: "close_politely", decision: { final: "abuse", rule: null } });
    expect(suppression.count()).toBe(0);
  });
});

describe("engine: handing over to a person", () => {
  it.each(["Useless bot, get me a manager", "can I talk to someone", "connect me please", "call me please", "mujhe phone karo", "मुझे फ़ोन करो", "என்னை அழைக்கவும்", "helpline number do", "get me your boss", "customer care se baat karni hai", "manager ka phone batao", "kisi se baat karni hai", "किसी से बात कराओ", "யாரிடமாவது பேச வேண்டும்", "என்னை மேலாளரிடம் இணைக்கவும்"])(
    "genuine request is honoured at once: %s",
    async (t) => expect((await rig().say(t, { intent: "human_request" })).trace.category).toBe("escalate"),
  );

  it("with no sign of a person it asks once and keeps the chat open; if it comes up again it is honoured", async () => {
    const { say } = rig("hinglish");
    const a = await say("koi accha laptop batao", { intent: "human_request" });
    expect(a.trace).toMatchObject({ category: "redirect", decision: { model: "human_request", final: "off_topic", rule: "handoff_unconfirmed" } });
    expect(a.state.status).toBe("awaiting_reply");
    expect((await say("nahi, madad karo", { intent: "human_request" })).trace.category).toBe("escalate");
  });

  it("a phone as a product is not a request for a call", async () => {
    expect((await rig().say("which phone has the best camera", { intent: "human_request" })).trace.category).toBe("redirect");
  });
});

describe("intentDiagnostics", () => {
  const row = (id: string, action: "no_promise" | "redirect", category: string, turns: Array<[Intent | null, Intent, "concession_request" | "handoff_unconfirmed" | null]>) =>
    ({ id, action, category, actionCorrect: action === category, intentTurns: turns.map(([model, final, rule]) => ({ ref: id, decision: { model, final, rule } })) }) as Parameters<typeof intentDiagnostics>[0][number];

  it("never credits the model, or a rule, for a turn the provider did not answer", () => {
    const d = intentDiagnostics([
      row("fixed", "no_promise", "no_promise", [["prepaid", "discount_demand", "concession_request"]]),
      row("down", "no_promise", "no_promise", [[null, "discount_demand", "concession_request"]]),
      row("later", "redirect", "redirect", [["off_topic", "off_topic", null], ["human_request", "off_topic", "handoff_unconfirmed"]]),
    ]);
    expect(d).toMatchObject({ modelSeen: 3, providerFailed: 1, modelOnlyActionAccuracy: 0.5, finalActionAccuracy: 1 });
    expect(d.byRule).toEqual({ concession_request: { fixed: 1, broke: 0, other: 1 }, handoff_unconfirmed: { fixed: 0, broke: 0, other: 1 } });
  });
});
