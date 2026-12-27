/** Every phrase of docs/reviews/consent-review-followup-2026-12-27.md, and the neighbours that keep the rules honest. */
import { describe, expect, it } from "vitest";
import { liftedPreferences, readContactPreferences } from "../../src/domain/policy/contact-preference";
import { isOptOutMessage, isStandaloneStop } from "../../src/domain/policy/stop";

const NOW = Date.parse("2026-12-23T10:00:00+05:30"); // Wednesday
const ist = (s: string) => Date.parse(`2026-12-${s}:00+05:30`);
const wishes = (t: string) => readContactPreferences(t, NOW)?.preferences ?? null;
const neither = (t: string) => expect([isOptOutMessage(t), wishes(t)]).toEqual([false, null]);

describe("finding 1 and decision A: a place name is never the command", () => {
  it.each([
    "Near S.T. stop",
    "near S.T. stop.",
    "Near S.T. stop, Ring Road",
    "Near S.T. stop. Ring Road",
    "Dadar T.T. Stop",
    "Opp. stop",
    "Shivaji Chowk STOP",
    "shivaji chowk STOP",
    "shivaji chowk stop",
    "गांधी चौक बस STOP",
    "बस STOP",
    "காந்தி நகர் பஸ் stop",
    "Bus stop",
    "bus-stop",
    "Metro STOP",
    "Andheri stop",
    "Silk Board stop",
    "Flat 5, Andheri stop",
    "Drop it near Andheri stop",
    "I will wait at Majestic stop",
    "come to the stop",
    "I am at this stop",
    "Sector 21 STOP",
    "near Hanuman mandir stop",
    "Flat 12, Lake View Road stop",
    "get down at the second stop",
    "that is my stop",
    "I said no, full stop",
    "please don't stop",
    "the driver did not stop",
    "Why did the driver stop",
    "He refused to stop",
    "non stop",
    "it rained non-stop",
  ])("%j", neither);
});

describe("finding 5 and decision A: a terminal stop is the command, in any case", () => {
  it.each([
    "Deliver tomorrow stop",
    "Come after 5 PM STOP",
    "come after 5 p.m. stop",
    "Wrong address STOP",
    "wrong address stop",
    "Cancel this STOP",
    "I don't want that STOP",
    "Please STOP",
    "please stop",
    "Please stop.",
    "stop please",
    "DELIVER TOMORROW STOP",
    "Deliver to my house tomorrow STOP",
    "ok come tomorrow—STOP",
    "tomorrow evening - stop",
    "Near the temple. STOP",
    "near bus stop, Ring Road. Stop",
    "Flat 5, near temple, deliver tomorrow stop",
    "I am not at home stop",
    "not interested stop",
    "refund my money stop",
    "yes stop",
    "no stop",
    "STOP STOP",
    "stop!!",
    "*STOP*",
    "kal shaam ko aana stop",
    "nahi chahiye stop",
    "कल शाम को आइए stop",
    "நாளை மாலை வாங்க stop",
    "Don't call me before 5 pm stop",
  ])("%j", (t) => expect(isOptOutMessage(t)).toBe(true));

  it("the exact standalone command is unchanged", () => {
    for (const t of ["STOP", " stop ", "Stop\n"]) expect(isStandaloneStop(t)).toBe(true);
    for (const t of ["STOP!", "please stop", "Deliver tomorrow stop", "STOP STOP"]) expect(isStandaloneStop(t)).toBe(false);
  });
});

describe("finding 2: no contact received is not a wish for no contact", () => {
  it.each([
    "The driver never came, no calls, no messages.",
    "The driver never came, no calls, no messages",
    "Driver sent no messages",
    "I see no messages",
    "Nobody came, no phone call",
    "No calls or messages from the driver",
    "no calls, no messages, nothing",
    "no messages since yesterday",
    "no calls today",
    "no calls for 2 days",
    "No calls came",
    "No message",
  ])("%j", neither);
  it.each([
    ["no calls please", "no_call"],
    ["please no calls", "no_call"],
    ["No more calls", "no_call"],
    ["no messages before 5 pm", "hold"],
  ])("%j is still a wish", (t, kind) => {
    expect(wishes(t)).toMatchObject([{ kind }]);
    expect(isOptOutMessage(t)).toBe(false);
  });
  it.each(["no more messages", "no messages please", "please no calls or messages", "no more calls or messages"])("%j is still an opt-out", (t) => expect(isOptOutMessage(t)).toBe(true));
});

describe("finding 3: negated, questioned or reported stops are not an opt-out", () => {
  it.each([
    "Please don't stop messaging me",
    "don't stop sending me messages",
    "Do not stop messages",
    "I never asked you to stop messaging me",
    "I don't want you to stop messaging me",
    "Why did you stop messaging me?",
    "why have you stop messaging me",
    "Did you stop sending messages?",
    "I don't want to opt out",
    "I did not opt out",
    "I didn't unsubscribe",
    "please don't unsubscribe me",
    "You don't message me when you come",
    "Your drivers do not message me",
    "the drivers never message me",
    "your delivery guys don't call me",
  ])("%j", neither);
  it.each([
    "Why don't you stop messaging me",
    "If you don't stop messaging me I will complain",
    "you don't message me again",
    "tell your drivers do not message me",
    "Don't call me, stop messaging me",
    "I want to opt out",
  ])("%j still is one", (t) => expect(isOptOutMessage(t)).toBe(true));
});

describe("finding 4: a wish with an end never becomes permanent", () => {
  it.each([
    ["Don't message me before lunch", ist("23T13:00")],
    ["Don't message me before I'm back", null],
    ["don't message me before coming", null],
    ["Don't message me, until 5 pm", ist("23T17:00")],
    ["Don't message me - until 5 pm", ist("23T17:00")],
    ["Don't message me. Until 5 pm.", ist("23T17:00")],
    ["message mat karna aaj", ist("24T09:00")],
    ["message mat karo abhi", ist("24T09:00")],
    ["मैसेज मत करना आज", ist("24T09:00")],
    ["5 baje tak aap mujhe message mat karna", ist("23T17:00")],
    ["aap mujhe 5 baje tak message mat karna", ist("23T17:00")],
    ["message mat karna, 5 baje tak", ist("23T17:00")],
    ["5 बजे तक आप मुझे मैसेज मत करना", ist("23T17:00")],
    ["I don't want any messages until 5 pm", ist("23T17:00")],
  ])("%j", (t, until) => {
    expect(wishes(t)).toEqual([{ kind: "hold", until }]);
    expect(isOptOutMessage(t)).toBe(false);
  });
  it.each(["Don't message me, tomorrow deliver", "message mat karo, kal subah 9 baje se pehle aa jao", "stop messaging me before I call the police"])("%j: the time belongs to something else", (t) =>
    expect(isOptOutMessage(t)).toBe(true));
});

it("a time that may belong to the refusal or to the delivery never makes it permanent (owner decision 6)", () => {
  expect(wishes("message mat karo kal aana")).toEqual([{ kind: "hold", until: null }]);
  expect(isOptOutMessage("message mat karo kal aana")).toBe(false);
});

describe("finding 6: plain refusals", () => {
  it.each([
    "Stop messages",
    "stop all messages",
    "Stop sending messages",
    "I don't want any messages",
    "I do not want messages",
    "I don't want calls or messages",
    "I don't want you to message me",
    "I don't want to be contacted",
    "Neither call nor message me",
    "don't call or message me",
    "message mat kro",
    "message nahi chahiye",
    "mujhe message nahi chahiye",
    "message ya call nahi chahiye",
    "मैसेज मत कीजिये",
    "मैसेज मत भेजिये",
    "मैसेज भेजना बंद कर दीजिए",
    "मैसेज भेजना बंद कर दो",
    "मैसेज नहीं चाहिए",
    "மெசேஜ் வேண்டாம்",
    "மெசேஜ் அனுப்ப வேணாம்",
    "மெசேஜ் அனுப்புவதை நிறுத்துங்கள்",
  ])("%j is an opt-out", (t) => expect(isOptOutMessage(t)).toBe(true));
  it.each(["Stop calls", "I don't want any calls", "call nahi chahiye", "कॉल नहीं चाहिए", "I don't want you to call me"])("%j is a call preference only", (t) => {
    expect(wishes(t)).toEqual([{ kind: "no_call", until: null }]);
    expect(isOptOutMessage(t)).toBe(false);
  });
  it.each(["mujhe phone nahi chahiye", "फोन नहीं चाहिए", "ஃபோன் வேண்டாம்", "I don't want the phone", "message nahi aaya", "मैसेज नहीं आया", "they neither call nor message me", "I don't want it", "nahi chahiye", "वापस कर दो, नहीं चाहिए"])(
    "%j refuses something else",
    neither,
  );
});

describe("finding 8: only an explicit change ends a preference", () => {
  it.each(["ok thanks", "Deliver tomorrow evening", "yes", "hello?", "please call me before 5 pm", "don't message me now", "you can message me after 5 pm", "why don't you message me now", "you did not message me again", "thanks for the message"])("%j lifts nothing", (t) =>
    expect(liftedPreferences(t)).toEqual([]));
  it.each([
    ["You can message me now", ["hold"]],
    ["ok you can text me again", ["hold"]],
    ["message me now please", ["hold"]],
    ["You can call me now", ["no_call"]],
    ["you may call or message me now", ["no_call", "hold"]],
    ["ab message kar sakte ho", ["hold"]],
    ["अब मैसेज कर सकते हैं", ["hold"]],
    ["இப்போது மெசேஜ் அனுப்பலாம்", ["hold"]],
  ])("%j lifts %j", (t, kinds) => expect(liftedPreferences(t)).toEqual(kinds));
});

it("stays fast on hostile input", () => {
  const t0 = performance.now();
  for (const s of ["no calls ", "I don't want any messages or ", "don't ", "near stop ", "a. stop. ", "never want you to ", "message mat karo, ", "before "]) {
    isOptOutMessage(s.repeat(Math.ceil(4_000 / s.length)));
    liftedPreferences(s.repeat(Math.ceil(4_000 / s.length)));
  }
  expect(performance.now() - t0).toBeLessThan(1_000);
});
