/**
 * Owner decisions of 2026-12-27 (docs/contact-policy.md) and the classes of wording the consent re-review found open.
 * Time phrases are crossed with positions and languages: the rule is "a refusal with a time is never permanent".
 */
import { describe, expect, it } from "vitest";
import { liftedPreferences, readContactPreferences, type AskedWish } from "../../src/domain/policy/contact-preference";
import { isOptOutMessage, stopIsUnclear } from "../../src/domain/policy/stop";

const NOW = Date.parse("2026-12-23T10:00:00+05:30"); // Wednesday
const wishes = (t: string, asked?: AskedWish) => readContactPreferences(t, NOW, asked ? { asked } : {})?.preferences ?? null;
const kind = (t: string) => (isOptOutMessage(t) ? "opt_out" : stopIsUnclear(t) ? "asks" : (wishes(t)?.map((p) => p.kind).join("+") ?? "none"));
const at = (s: string) => Date.parse(`${s}:00+05:30`);

describe("decision 1: STOP at the start", () => {
  it.each(["STOP wrong number", "stop wrong number", "Stop - wrong number", "STOP, this is a wrong number", "stop now", "STOP NOW", "Stop immediately", "please stop now", "stop karo", "Stop! wrong person", "stop this", "STOP not interested", "stop now please", "stop right now"])("%j", (t) => expect(kind(t)).toBe("opt_out"));
  it.each(["stop it", "STOP IT", "please stop it", "stop it now", "Hello, stop it", "stop at the gate", "stop the delivery", "stop near the temple", "stop now and deliver to my neighbour", "Tell him to stop at the wrong number house", "stop it at the gate and call the guard", "Stop the driver", "stop wasting my time", "the bus will stop now at the gate", "stop delivery today"])("%j is not", (t) => expect(kind(t)).toBe("none"));
  it("'Stop, don't call me' stays a call preference", () => expect(kind("Stop, don't call me")).toBe("no_call"));
});

describe("a final STOP, whatever the punctuation or the complaint before it", () => {
  it.each([
    "Stop,", "stop:", "STOP -", "STOP/", "stop…", "(stop)", "tomorrow evening, stop", "wrong number, stop", "scam STOP", "fraud STOP", "fraud company stop", "worst service stop", "pathetic STOP", "never mind STOP", "not required STOP",
    "ordered by mistake stop", "bye STOP", "போதும் stop", "தேவையில்லை STOP", "தவறான எண் STOP", "தொந்தரவு செய்யாதீர்கள் STOP", "I moved to Pune STOP", "shifted to Noida STOP", "I am out of station STOP", "I am in hospital STOP",
  ])("%j", (t) => expect(kind(t)).toBe("opt_out"));
  it.each(["I didn't say stop", "I never said stop", "I did not type stop", "I never asked you to stop"])("%j is not", (t) => expect(kind(t)).toBe("none"));
});

describe("decision 4: a place name never opts anyone out", () => {
  it.each(["Shivaji chowk, stop", "Dadar, stop", "Near Ganesh temple, Kothrud - stop", "Kurla stop", "Andheri East stop", "I am at the hospital STOP", "I am at Kurla stop", "Shivaji Chowk – stop"])("%j: we ask", (t) => expect(kind(t)).toBe("asks"));
  it.each(["Near S.T. stop", "Shivaji Chowk STOP", "गांधी चौक बस STOP", "near bus stop", "opposite old bus stop"])("%j is an address", (t) => expect(kind(t)).toBe("none"));
  it.each(["Shivaji chowk, stop", "Dadar, stop", "Kurla stop"])("%j as the answer to an address question is kept as it is", (t) => {
    expect(isOptOutMessage(t, { addressField: true })).toBe(false);
    expect(stopIsUnclear(t, { addressField: true })).toBe(false);
  });
});

describe("decision 5: asking to be left alone", () => {
  it.each(["Leave me alone", "please leave me alone", "Just leave me alone!", "remove my number", "Remove my number from your list", "delete my number please", "take me off your list", "stop bothering me", "Stop spamming me", "ok stop disturbing me", "wrong number, remove my number", "will you leave me alone", "don't send me anything", "Please do not message me"])("%j", (t) => expect(kind(t)).toBe("opt_out"));
  it.each(["don't leave me alone", "He left me alone", "I told him to leave me alone", "the courier would not leave me alone", "remove my number and add 9812345678", "remove my number from the order and use my wife's", "don't remove my number", "did you remove my number", "I never said remove my number", "they stopped bothering me", "Remove my old address", "leave the parcel alone at the door"])("%j is not", (t) => expect(kind(t)).toBe("none"));
  it.each(["leave me alone until 5 pm", "leave me alone today", "leave me alone for now", "stop bothering me for 2 hours", "today leave me alone", "stop disturbing me till tomorrow"])("%j is temporary", (t) => expect(kind(t)).toBe("hold"));
});

describe("decisions 2 and 3: too much, or the wrong channel, is no opt-out", () => {
  it.each(["Don't message me so much", "don't message me every day", "stop messaging me again and again", "Don't text me so often", "don't send me so many messages", "stop sending so many messages", "itne message mat karo", "baar baar message mat karo", "message baar baar mat karo", "roz message mat karo", "इतने मैसेज मत करो", "बार बार मैसेज मत करो", "don't message me unless it's urgent", "அடிக்கடி மெசேஜ் வேண்டாம்"])("%j is about how often", (t) => expect(kind(t)).toBe("frequency"));
  it.each([["once a day", "daily"], ["only once a week", "weekly"], ["only if it's important", "important_only"], ["din me ek baar", "daily"], ["दिन में एक बार", "daily"]])("the answer %j", (t, code) => expect(wishes(t, "frequency")).toEqual([{ kind: "frequency", code, until: null }]));
  it.each(["come any day", "deliver next week", "where is my order today", "ok"])("%j is no answer to it", (t) => expect(wishes(t, "frequency")).toBeNull());
  it.each([
    ["Don't message me on WhatsApp", "whatsapp"], ["don't message me on WhatsApp, use this chat", "whatsapp"], ["whatsapp pe message mat karo", "whatsapp"], ["stop messaging me on whatsapp", "whatsapp"], ["don't whatsapp me", "whatsapp"], ["व्हाट्सएप पर मैसेज मत करो", "whatsapp"], ["don't contact me by email", "email"], ["Don't contact me by SMS", "sms"],
  ])("%j is about that channel", (t, code) => { expect(isOptOutMessage(t)).toBe(false); expect(wishes(t)).toEqual([{ kind: "no_channel", code, until: null }]); });
  it.each(["Don't contact me by phone or message", "don't message me on this chat", "Don't message me on WhatsApp. STOP", "don't message me"])("%j is still an opt-out", (t) => expect(kind(t)).toBe("opt_out"));
});

describe("decision 6: a refusal with a time is never permanent", () => {
  const EN = ["today", "tonight", "tomorrow", "this week", "at night", "in the morning", "from 2 to 4 pm", "for 1.5 hours", "for one and a half hours", "2 hours", "all day", "the whole week", "till 5pm", "b4 5pm", "until Friday", "during office hours", "while I'm at work", "after 9 pm", "from tomorrow till Monday", "for a few days", "until I am back", "over the weekend", "this month", "later today", "for some time"];
  const REFUSE = ["don't message me", "please don't text me", "do not contact me", "stop messaging me", "no messages please", "leave me alone"];
  const crossed = EN.flatMap((e) => REFUSE.flatMap((r) => [`${e} ${r}`, `${r} ${e}`]));
  const HI = ["aaj", "aaj ke liye", "kuch der", "thodi der", "is hafte", "din me", "office time me", "abhi", "kal tak", "shaam tak", "5 baje tak", "2 ghante", "raat ko", "diwali tak"].flatMap((e) => [`${e} message mat karo`, `message ${e} mat karo`, `message mat karo ${e}`, `${e} mujhe message mat bhejo`]);
  const DEV = ["आज", "आज के लिए", "थोड़ी देर", "दिन में", "अभी", "शाम तक", "5 बजे तक", "इस हफ्ते", "2 घंटे"].flatMap((e) => [`${e} मैसेज मत करो`, `मैसेज ${e} मत करो`, `मैसेज मत करो ${e}`]);
  const TA = ["இன்னைக்கு", "இன்றைக்கு", "இரவில்", "கொஞ்ச நேரம்", "5 மணி வரைக்கும்", "இப்போ", "நாளை வரை"].flatMap((e) => [`${e} மெசேஜ் வேண்டாம்`, `மெசேஜ் ${e} வேண்டாம்`]);
  it("in every position and language", () => expect([...crossed, ...HI, ...DEV, ...TA].filter((t) => kind(t) !== "hold").map((t) => `${t} => ${kind(t)}`)).toEqual([]));
  it.each([
    ["today don't message me", "2026-12-24T09:00"], ["don't message me this week", "2026-12-28T09:00"], ["stop messaging me this week", "2026-12-28T09:00"], ["don't message me for one and a half hours", "2026-12-23T11:30"], ["don't message me for 1.5 hours", "2026-12-23T11:30"],
    ["don't message me until new year", "2027-01-01T09:00"], ["don't message me from 2 to 4 pm", "2026-12-23T16:00"], ["Don't message me, not until 6 pm", "2026-12-23T18:00"], ["don't message me from tomorrow till Monday", "2026-12-28T09:00"], ["message shaam tak mat bhejo", "2026-12-23T16:00"], ["message mat karo aaj ke liye", "2026-12-24T09:00"], ["please don't message me b4 5pm", "2026-12-23T17:00"],
  ])("%j ends at %s", (t, end) => expect(wishes(t)).toEqual([{ kind: "hold", until: at(end) }]));
  it.each(["don't message me until I am back", "don't message me during office hours", "don't message me while I'm at work", "don't message me until after Pongal", "diwali tak message mat karo", "come tomorrow don't message me"])("%j: the end is not known, so none is stored", (t) => expect(wishes(t)).toEqual([{ kind: "hold", until: null }]));
  it.each([["5 pm", "2026-12-23T17:00"], ["until 5 pm", "2026-12-23T17:00"], ["tomorrow evening", "2026-12-24T16:00"], ["2 hours", "2026-12-23T12:00"], ["kal tak", "2026-12-24T09:00"], ["till Monday please", "2026-12-28T09:00"], ["कल तक", "2026-12-24T09:00"]])("the answer %j to 'until when?'", (t, end) => expect(wishes(t, "hold_end")).toEqual([{ kind: "hold", until: at(end) }]));
  it.each(["deliver tomorrow evening", "ok", "yes", "where is my parcel", "I don't know"])("%j is no answer to it", (t) => expect(wishes(t, "hold_end")).toBeNull());
  it("a time beside another wish stays with it", () => {
    expect(readContactPreferences("come tomorrow don't message me", NOW)!.rest).toBe("come tomorrow");
  });
});

describe("still permanent", () => {
  it.each(["don't message me", "Stop messaging me now", "don't message me from now on", "don't message me now or ever again", "aaj ke baad message mat karo", "I told you 2 days ago don't message me", "stop messaging me day and night", "messages mat bhejo", "message na bheje", "मुझे मेसेज मत करो", "மெசேஜ் அனுப்பாதே", "மெசேஜ் நிறுத்துங்க", "message venam", "unsubscribe", "don't message me at any time", "stop messaging me for the rest of my life", "இனி மெசேஜ் வேண்டாம்", "could you please not message me"])("%j", (t) => expect(kind(t)).toBe("opt_out"));
});

describe("negated or asked, not wished", () => {
  it.each(["I am not asking you to stop messages", "I'm not saying stop messaging me", "I am not telling you to stop messaging me", "Nobody asked you to stop messaging me", "no need to stop messages", "You should not stop sending updates", "mujhe unsubscribe mat karo", "unsubscribe nahi karna hai", "opt out nahi karna", "opt-out mat karo", "don't stop messaging me", "please don't unsubscribe me"])("%j", (t) => expect(kind(t)).toBe("none"));
  it.each(["how to opt out?", "Do I have to unsubscribe?", "how do I unsubscribe"])("%j: we say how", (t) => expect(kind(t)).toBe("asks"));
});

describe("decision 7: only permission lifts a hold", () => {
  it.each([
    "ab message karo mat", "ab message bhejo mat", "ab message mat karo", "aap mujhe message kar sakte ho lekin shaam ke baad", "aap mujhe message kar sakte ho kal", "aap mujhe message kar sakte ho agar urgent ho", "आप मुझे मैसेज कर सकते हैं लेकिन 5 बजे के बाद", "ab message kar do driver ko",
    "ab message bhejo use", "driver ko bolo mujhe call kar sakte ho", "आप कल मुझे कॉल कर सकते हैं", "You can message me, but after 5", "You can message me. But only after 5", "you can message me from tomorrow", "ok thanks", "hello?",
  ])("%j does not", (t) => expect(liftedPreferences(t)).toEqual([]));
  it.each([["You can message me now", ["hold"]], ["ab mujhe message kar sakte ho", ["hold"]], ["haan ab message karo", ["hold"]], ["अब मुझे मैसेज कर सकते हैं", ["hold"]], ["ab call kar sakte ho", ["no_call"]], ["இப்போது மெசேஜ் அனுப்பலாம்", ["hold"]]])("%j does", (t, k) => expect(liftedPreferences(t)).toEqual(k));
  it.each([
    ["You can message me, but after 5", "2026-12-23T17:00"], ["you can message me after 5 pm", "2026-12-23T17:00"], ["You can message me. But only after 5 pm", "2026-12-23T17:00"], ["only message me after 6 pm", "2026-12-23T18:00"], ["you can message me from tomorrow", "2026-12-24T09:00"],
    ["aap mujhe message kar sakte ho lekin 5 baje ke baad", "2026-12-23T17:00"], ["aap mujhe message kar sakte ho lekin shaam ke baad", "2026-12-23T16:00"], ["आप मुझे मैसेज कर सकते हैं लेकिन 5 बजे के बाद", "2026-12-23T17:00"],
  ])("%j holds until %s", (t, end) => expect(wishes(t)).toEqual([{ kind: "hold", until: at(end) }]));
});

describe("ordinary messages stay ordinary", () => {
  it.each(["please come tomorrow evening", "you can call me after 5 pm", "deliver before 5 pm today", "the driver did not message me today", "leave it at the door", "I want to return it", "message dekha lekin kal aana", "kal shaam ko bhej do", "Flat 5 near bus stop ring road", "I am not at home today", "no message came today", "send me a message when you arrive", "my number is 9812345678", "why was my order not delivered this week?"])("%j", (t) => expect(kind(t)).toBe("none"));
});
