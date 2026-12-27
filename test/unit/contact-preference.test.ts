/** Owner policy 2: call-only and time-bound requests are not an opt-out; STOP and its equivalents still are. */
import { describe, expect, it } from "vitest";
import { readContactPreferences } from "../../src/domain/policy/contact-preference";
import { detectNaturalLanguageOptOut, isOptOutMessage } from "../../src/domain/policy/stop";

const NOW = Date.parse("2026-12-23T10:00:00+05:30"); // Wednesday
const ist = (s: string) => Date.parse(`2026-12-${s}:00+05:30`);
const all = (t: string, now = NOW, addressField = false) => readContactPreferences(t, now, { addressField });
/** The only preference of the message, or null. */
const read = (t: string, now = NOW) => {
  const r = all(t, now);
  if (r) expect(r.preferences).toHaveLength(1);
  return r ? { ...r.preferences[0]!, rest: r.rest } : null;
};

describe("phone-call preference", () => {
  it.each([
    "don’t call me",
    "Do not call me again",
    "Please stop calling me",
    "never call me on this",
    "no calls please",
    "Don't contact me by phone",
    "Don't call me, just message me here",
    "don't call and message me instead",
    "don't call me, text me",
    "Stop, don't call me",
    "stop don't call me",
    "mujhe phone mat karo",
    "मुझे फोन मत कीजिए",
    "கால் பண்ணாதீங்க",
  ])("%j is a no-call preference with no end, not an opt-out", (t) => {
    expect(read(t)).toMatchObject({ kind: "no_call", until: null, rest: null });
    expect(isOptOutMessage(t)).toBe(false);
  });

  it.each([
    ["Don't call me before 5 pm", "23T17:00"],
    ["before 5 pm don't call me", "23T17:00"],
    ["Don't contact me by phone until tomorrow", "24T09:00"],
    ["don't call me today", "24T09:00"],
    ["5 baje se pehle call mat karna", "23T17:00"],
    ["5 बजे से पहले कॉल मत करना", "23T17:00"],
    ["५ बजे से पहले कॉल मत करना", "23T17:00"],
    ["5 மணிக்கு முன் அழைக்க வேண்டாம்", "23T17:00"],
  ])("%j is a no-call preference until %s", (t, until) => {
    expect(read(t)).toMatchObject({ kind: "no_call", until: ist(until), rest: null });
    expect(isOptOutMessage(t)).toBe(false);
  });

  it("keeps the rest of the message for the conversation", () => {
    expect(read("Don't call me before 5 pm, come tomorrow evening")!.rest).toBe("come tomorrow evening");
    expect(read("Please deliver tomorrow morning but don't call me")!.rest).toBe("Please deliver tomorrow morning");
    expect(read("call mat karna, kal shaam ko aa jao")!.rest).toBe("kal shaam ko aa jao");
    expect(read("yes, and don't call me")!.rest).toBe("yes");
    expect(read("no, don't call me")!.rest).toBe("no");
    expect(read("Please don't call me before 5 pm.")!.rest).toBeNull();
  });

  it("reads several wishes in one message", () => {
    expect(all("Don't call me. Don't message me until 5 pm. Come tomorrow evening")).toEqual({
      preferences: [{ kind: "no_call", until: null }, { kind: "hold", until: ist("23T17:00") }],
      rest: "Come tomorrow evening",
    });
  });
});

describe("temporary contact hold", () => {
  it.each([
    ["Don't message me until 5 pm", "23T17:00"],
    ["Until 5 pm don't message me", "23T17:00"],
    ["Don't contact me until 5 pm", "23T17:00"],
    ["don't text me before 5.30 p.m.", "23T17:30"],
    ["Do not message me till 5", "23T17:00"],
    ["Don't message me until 9 am", "24T09:00"],
    ["please don't message me until tomorrow", "24T09:00"],
    ["Don't contact me until tomorrow evening", "24T16:00"],
    ["don't message me until tomorrow 11 am", "24T11:00"],
    ["Don't message me until Friday", "25T09:00"],
    ["Don't message me on Sunday", "28T09:00"],
    ["don't send me messages until 5 pm", "23T17:00"],
    ["stop messaging me until 5 pm", "23T17:00"],
    ["Don't call or message me until 5 pm", "23T17:00"],
    ["no messages before 5 pm", "23T17:00"],
    ["Don't message me for 2 hours", "23T12:00"],
    ["Don't message me for half an hour", "23T10:30"],
    ["Don't message me until 10 minutes", "23T10:10"],
    ["Don't message me until 5 days later", "28T10:00"],
    ["Don't message me right now", "24T09:00"],
    ["don't message me today", "24T09:00"],
    ["Don't message me until 28 December", "28T09:00"],
    ["Don't message me until Dec 28, 4 pm", "28T16:00"],
    ["Don't message me until the 29th", "29T09:00"],
    ["5 baje tak message mat karna", "23T17:00"],
    ["kal tak mujhe message mat bhejo", "24T09:00"],
    ["shaam 6 baje tak msg mat karo", "23T18:00"],
    ["5 baje tak call ya message mat karo", "23T17:00"],
    ["raat 12 baje tak message mat karo", "24T00:00"],
    ["raat 2 baje tak message mat karo", "24T02:00"],
    ["2 din tak message mat karo", "25T10:00"],
    ["2 ghante tak message mat karo", "23T12:00"],
    ["somvar tak message mat karo", "28T09:00"],
    ["aaj message mat karo", "24T09:00"],
    ["आज मैसेज मत भेजो", "24T09:00"],
    ["5 बजे तक मैसेज मत भेजो", "23T17:00"],
    ["५ बजे तक मैसेज मत भेजो", "23T17:00"],
    ["सोमवार तक मैसेज मत भेजो", "28T09:00"],
    ["5 மணி வரை மெசேஜ் அனுப்ப வேண்டாம்", "23T17:00"],
    ["2 நாள் வரை மெசேஜ் அனுப்ப வேண்டாம்", "25T10:00"],
  ])("%j holds until %s", (t, until) => {
    expect(read(t)).toEqual({ kind: "hold", until: ist(until), rest: null });
    expect(isOptOutMessage(t)).toBe(false);
  });

  it("a month, and a date in the next year", () => {
    expect(read("don't message me for a month")).toMatchObject({ until: NOW + 30 * 86_400_000 });
    expect(read("Don't message me until Jan 5")).toMatchObject({ until: Date.parse("2027-01-05T09:00:00+05:30") });
  });

  it.each(["Don't message me until I am back home", "Don't message me while I am at work"])("%j has no readable end: a hold without one, never an opt-out", (t) => {
    expect(read(t)).toEqual({ kind: "hold", until: null, rest: null }); // owner decision 6
    expect(isOptOutMessage(t)).toBe(false);
  });

  it("a time already past means the next one", () => {
    expect(read("Don't message me until 5 pm", ist("23T18:00"))).toMatchObject({ until: ist("24T17:00") });
    expect(read("raat 2 baje tak message mat karo", ist("23T00:30"))).toMatchObject({ until: ist("23T02:00") });
  });

  it("keeps the rest of the message", () => {
    expect(read("Don't message me until 5 pm. Deliver tomorrow evening")!.rest).toBe("Deliver tomorrow evening");
  });
});

describe("a permanent request is an opt-out", () => {
  it.each([
    "STOP",
    " stop ",
    "Don't call me before 5 pm. STOP",
    "Don't message me until 5 pm. Stop!",
    "Don't call me\nSTOP",
    "STOP. Don't call me",
    "Don't call me before 5 pm STOP",
    "Don't call me before 5 pm stop",
    "Don't message me until 5 pm STOP",
    "Don't call me, stop",
    "please come tomorrow evening STOP",
    "I already told you - stop!",
    "कल शाम को आइए STOP",
    "Stop messaging me now",
    "stop messaging me before I call the police",
    "don't contact me after today",
    "don't message me now or ever again",
    "aaj ke baad message mat karo",
    "आज के बाद मैसेज मत भेजो",
    "Don't contact me by phone or message",
    "do not call me, text me or contact me",
    "don't call me again or message",
    "don't call me or send me messages",
    "don't call, text or message me",
    "don't message me again",
    "Don't contact me",
    "Please stop sending me messages",
    "don't call or message me",
    "stop calling and messaging me",
    "Don't call me. Stop messaging me.",
    "Don't call me before 5 pm, actually unsubscribe",
    "don't send me any more messages",
    "I told you don't message me",
    "unsubscribe",
    "stop bhejna band karo",
    "message mat bhejo",
    "call mat karo, message mat karo",
    "message ya call mat karo",
    "मुझे मैसेज मत भेजो",
    "कॉल या मैसेज मत करो",
    "மெசேஜ் அனுப்ப வேண்டாம்",
  ])("%j", (t) => {
    expect(isOptOutMessage(t)).toBe(true);
  });
  it("only the bare word is the gold command", () => {
    expect(detectNaturalLanguageOptOut("STOP")).toBe(false);
  });
});

describe("ordinary messages are neither", () => {
  it.each([
    "deliver before 5 pm tomorrow",
    "Please call me before 5 pm",
    "The courier did not call me",
    "Don't stop the delivery, deliver tomorrow",
    "kal shaam 5 baje tak aa jao",
    "stop wasting my time",
    "Flat 5, near bus stop, Ring Road",
    "Flat 5 near bus stop ring road",
    "near bus stop. Ring Road",
    "Metro stop ke paas, gali 4",
    "Flat 5, near bus stop",
    "Flat 5, near the bus STOP",
    "Opposite Nehru Nagar STOP",
    "near the temple stop",
    "I will wait at the last stop",
    "please don't stop",
    "drop at the bus stop call me when you arrive",
    "last stop, message me there",
    "don't ring the bell, leave it with the guard",
    "don't call it off",
    "don't call the neighbour",
    "the driver never calls before coming",
    "no call received, please deliver tomorrow",
    "I got no calls",
    "call na kare to ghar ke bahar rakh dena",
    "कॉल न करें तो घर के बाहर रख देना",
    "why don't you message me before coming",
    "if you don't call me I will miss it",
    "if you don't message me I will miss it",
  ])("%j", (t) => {
    expect(read(t)).toBeNull();
    expect(isOptOutMessage(t)).toBe(false);
  });

  it("in answer to an address question a wish counts only as a clause of its own", () => {
    expect(all("Flat 12 don't call me Lane, Rose Apartments", NOW, true)).toBeNull();
    expect(all("Flat 12, Rose Apartments, don't call me", NOW, true)).toMatchObject({ rest: "Flat 12, Rose Apartments" });
    expect(all("don't call me", NOW, true)).toMatchObject({ rest: null });
  });

  it("stays fast on hostile input", () => {
    const t0 = performance.now();
    for (const s of ["don't call me or ", "until 5 pm ", "stop ", "kal ", "message ya ", "कल को "]) isOptOutMessage(s.repeat(Math.ceil(2_000 / s.length)));
    expect(performance.now() - t0).toBeLessThan(500);
  });
});
