/**
 * Classes of wording found open by the final consent review of 2026-12-27, with phrases that were not used
 * to write the rules marked "unseen". The rule under test is the class, not the phrase.
 */
import { describe, expect, it } from "vitest";
import { liftedPreferences, readContactPreferences } from "../../src/domain/policy/contact-preference";
import { isOptOutMessage } from "../../src/domain/policy/stop";

const NOW = Date.parse("2026-12-23T10:00:00+05:30"); // Wednesday
const wishes = (t: string) => readContactPreferences(t, NOW)?.preferences ?? null;

describe("an address is never an opt-out", () => {
  it.each([
    "Flat 5 Andheri stop", "House 12 Majestic stop", "shop no 4 Dadar stop", "12 Kothrud stop", "2nd Main stop", "Near metro pillar 45 stop",
    "400013 Dadar stop", "My address is Andheri East stop", "landmark is Kurla stop", "मेरा घर अंधेरी stop",
    // unseen
    "Plot 9 Hinjewadi stop", "room 14 Lotus stop", "opposite pillar 112 stop", "3rd floor Sunrise stop", "address: 7 Banjara stop", "near km 12 stop", "மனை 4 வீடு அடையாறு stop", "Main gate stop",
  ])("%j", (t) => expect([isOptOutMessage(t), wishes(t)]).toEqual([false, null]));
  it.each(["Kurla stop", "Kurla, stop", "Main gate stop", "near office stop", "Lakshmi store stop", "Flat 12 stop", "green gate stop"])("%j as the answer to an address question", (t) => expect(isOptOutMessage(t, { addressField: true })).toBe(false));
  it.each(["STOP", "please stop", "stop please", "Near temple. STOP", "not interested stop", "deliver tomorrow stop", "stop messaging me", "unsubscribe"])("%j is still a command there", (t) => expect(isOptOutMessage(t, { addressField: true })).toBe(true));
});

describe("decision A: a terminal STOP is the command", () => {
  it.each([
    "Phone number 9812345678 STOP", "my number 9812345678 STOP", "order no 4521 STOP", "leave it outside STOP", "Come the day after STOP", "I told you before STOP",
    "as soon as you can STOP", "call me first STOP", "refund in full STOP", "Give it to Ramesh STOP", "I want you to stop", "I asked you to stop", "You need to stop", "you must stop",
    "STOP, thanks", "Stop, please", "I am in hospital STOP",
    // unseen
    "my order id is 88213 stop", "keep the parcel inside stop", "come next week stop", "pay me back stop", "you should stop", "I am telling you to stop", "hand it to Priya stop", "stop, ok", "leave it at my door stop", "I warned you before stop",
  ])("%j", (t) => expect(isOptOutMessage(t)).toBe(true));
  it.each(["I never asked you to stop", "I don't want you to stop", "tell me where you can stop", "Can you stop at the gate", "the bus can stop"])("%j is not", (t) => expect(isOptOutMessage(t)).toBe(false));
});

describe("a refusal with any time in it is a hold, never permanent", () => {
  it.each([
    "Don't message me for four hours", "don't message me for five days", "don't message me for several days", "stop messaging me for ten days", "chaar din tak message mat karo",
    "paanch baje tak message mat karna", "चार दिन तक मैसेज मत करो", "पाँच बजे तक मैसेज मत करना", "ஐந்து மணி வரை மெசேஜ் வேண்டாம்", "don't message me for the weekend",
    "don't message me over the weekend", "don't message me on weekdays", "don't message me next week", "don't message me this month", "don't message me at work",
    "don't message me when I am at work", "don't message me in office hours", "don't message me late at night", "don't message me early in the morning", "subah message mat karna",
    // unseen
    "don't text me during lunch", "please don't message me for the next couple of weeks", "don't message me while I'm driving", "stop texting me for twenty minutes", "don't contact me until after Pongal",
    "diwali tak message mat karo", "saat din tak message mat bhejo", "दिवाली तक मैसेज मत करो", "रात मैसेज मत करना", "பொங்கல் வரை மெசேஜ் வேண்டாம்", "don't message me in the next few hours", "do not message me for a while", "don't message me on public holidays", "don't message me through March",
  ])("%j", (t) => {
    expect(isOptOutMessage(t)).toBe(false);
    expect(wishes(t)).toMatchObject([{ kind: "hold" }]);
  });
  it.each(["don't message me on this number", "don't message me for any reason", "don't message me again", "don't message me when I already told you no", "don't message me in future", "stop messaging me for god's sake", "No SMS please", "एसएमएस मत भेजो", "message mat karo", "don't message me for the rest of my life"])("%j has no end: an opt-out", (t) => expect(isOptOutMessage(t)).toBe(true));
  it.each([
    ["don't message me until the 5th of February", "2027-02-05T09:00"], ["don't message me until January", "2027-01-01T09:00"], ["don't message me until next month", "2027-01-01T09:00"],
    ["paanch baje tak message mat karna", "2026-12-23T17:00"], ["don't message me until five pm", "2026-12-23T17:00"], ["don't message me over the weekend", "2026-12-28T09:00"], ["चार दिन तक मैसेज मत करो", "2026-12-27T10:00"], ["don't message me next week", "2027-01-04T09:00"], ["ஐந்து மணி வரை மெசேஜ் வேண்டாம்", "2026-12-23T17:00"],
  ])("%j ends at %s", (t, end) => expect(wishes(t)).toEqual([{ kind: "hold", until: Date.parse(`${end}:00+05:30`) }]));
});

describe("only permission takes a wish back", () => {
  it.each([
    "If you call me and message me again, I will complain", "I'll block you if you call and message me again", "I never said you can message me again", "who said you can message me now?",
    "did I say you can message me now?", "don't think you can message me again", "please don't, message me again", "ab message kar sakte ho kya", "If you text and call again, I will complain", "I don't think you can call me now",
    "don't call me again", "you can't message me now",
    // unseen
    "why would you message me again", "you can message me after 5 pm", "you can message me, but only after 5", "nobody said it's ok to message me now", "you call and message again and again", "can you message me now?", "unless it is urgent you can message me now", "kisne kaha ab message kar sakte ho", "ok thanks", "message me the tracking link",
  ])("%j does not", (t) => expect(liftedPreferences(t)).toEqual([]));
  it.each([
    ["Now you can message me", ["hold"]], ["You can now message me", ["hold"]], ["you can message me", ["hold"]], ["ok message me", ["hold"]], ["feel free to message me now", ["hold"]],
    ["it's ok to message me now", ["hold"]], ["mujhe message kar sakte ho", ["hold"]], ["ab mujhe message karo", ["hold"]],
    // unseen
    ["yes you may text me again", ["hold"]], ["don't call me, message me now", ["hold"]], ["you can call me", ["no_call"]], ["It is fine to call or message me again.", ["no_call", "hold"]], ["अब मुझे मैसेज कर सकते हैं", ["hold"]], ["I am back. You can message me here", ["hold"]],
  ] as const)("%j lifts %j", (t, kinds) => expect(liftedPreferences(t)).toEqual(kinds));
});

it("stays fast on long and repetitive input", () => {
  for (const s of ["don't message me for the ", "you can message me and ", "kal aana ", "stop flat 5 ", "in the at the on the "]) {
    const long = s.repeat(Math.ceil(4_000 / s.length));
    const t0 = performance.now();
    isOptOutMessage(long); readContactPreferences(long, NOW); liftedPreferences(long);
    expect(performance.now() - t0).toBeLessThan(500);
  }
});
