/**
 * Deterministic reading of an explicit delivery day and time slot (D4-4, revised).
 * Input is the SANITIZED text. Pure: no I/O, no logging, no model.
 *
 *   explicit  - one clear value: it wins over the model
 *   ambiguous - alternatives, negation, a correction, an open-ended or past reference, or a
 *               contradiction: the engine asks; neither this module nor the model guesses
 *   none      - nothing recognised: the model may interpret. `other` marks an unsupported but
 *               visible expression (a weekday, a date, "night", a clock time)
 *
 * This decides neither the intent nor the date: Sunday and the booking window stay in
 * policy/reattempt.ts, and the customer still confirms the readback before any write.
 */
import type { DayRef } from "../../shared/contracts/domain";
import type { Slot } from "../../shared/contracts/tms";
import { addDays, istDate, istWeekday } from "../time/ist";

export type ExplicitDay = Exclude<DayRef, "unspecified">;
export type FieldReading<T> = { kind: "explicit"; value: T } | { kind: "ambiguous" } | { kind: "none"; other: boolean };
export interface TemporalReading {
  day: FieldReading<ExplicitDay>;
  slot: FieldReading<Slot>;
  /** The message is only the recognised words ("tomorrow please"): there is nothing left for the model to interpret. */
  bare: boolean;
}

/** Whole-word match in any script (\b is ASCII-only: it would find कल inside निकल). */
const word = (alternatives: string) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${alternatives})(?![\\p{L}\\p{M}\\p{N}])`, "giu");

/** Greetings are not slots; polite negatives ("can't you come…", "don't forget…") are not refusals. */
const NOT_TEMPORAL = word(
  "good\\s+(?:morning|afternoon|evening|night)|(?:காலை|மதிய|மாலை)\\s*வணக்கம்|(?:can'?t|won'?t|why\\s+don'?t)\\s+you|don'?t\\s+forget|mat\\s+bhool\\p{L}*|bhool\\p{L}*\\s+mat|(?:not|won'?t\\s+be)\\s+a\\s+problem",
);

/** Longest first: "day after tomorrow" and "நாளை மறுநாள்" contain the word for tomorrow. Matches are consumed. */
const DAYS: Array<[ExplicitDay, RegExp]> = [
  ["day_after", word("day[\\s-]+after[\\s-]+tomorrow|parson?|परसों|நாளை(?:க்கு)?\\s*மறு(?:நாள்|தினம்)")],
  ["tomorrow", word("tomorrow|kal|कल|நாளை(?:க்கு|யும்)?")],
  ["today", word("today|aaj|आज|இன்று|இன்றும்|இன்றைக்கு|இன்னைக்கு")],
];
const SLOTS: Array<[Slot, RegExp]> = [
  ["morning", word("morning|subah|सुबह|காலை(?:யில்)?")],
  ["afternoon", word("afternoon|dopahar|दोपहर|மதியம்")],
  ["evening", word("evening|shaam|sham|शाम|மாலை(?:யில்)?")],
];
const DAY_OFFSET: Record<ExplicitDay, number> = { today: 0, tomorrow: 1, day_after: 2 };

/** Index = weekday number (0 = Sunday). */
const WEEKDAYS = [
  "sunday|ravivaar|itvaar|रविवार|इतवार|ஞாயிறு",
  "monday|somvaar|सोमवार|திங்கள்",
  "tuesday|mangalvaar|मंगलवार|செவ்வாய்",
  "wednesday|budhvaar|बुधवार|புதன்",
  "thursday|guruvaar|गुरुवार|வியாழன்",
  "friday|shukravaar|शुक्रवार|வெள்ளி",
  "saturday|shanivaar|शनिवार|சனி",
].map(word);
const MONTH = "jan(?:uary)?|feb(?:ruary)?|march|april|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const COUNT = "(?:\\d{1,2}|two|three|do|teen|दो|तीन|இரண்டு|மூன்று)";
const OTHER_DAY = word(
  `\\d{1,2}(?:st|nd|rd|th)(?!\\s+(?:floor|cross|street|road|lane|block|main|phase|sector|stage))|(?:in|after|within)\\s+${COUNT}\\s+days?|${COUNT}\\s+(?:days?\\s+(?:later|after)|din\\s+baad|दिन\\s+बाद|நாள்\\s+கழித்து)|\\d{1,2}\\s*(?:${MONTH})|(?:${MONTH})\\s*\\d{1,2}|\\d{1,2}/\\d{1,2}|tonight|day\\s+after|next\\s+(?:week|month)|weekend|agle\\s+hafte|अगले\\s+हफ़?्ते|அடுத்த\\s+வாரம்`,
);
const OTHER_SLOT = word("night|tonight|midnight|raat|रात|இரவு");
const CLOCK = /(?<![\p{L}\p{N}])(?:(\d{1,2})(?::\d{2})?\s*([ap])\.?m|noon)(?![\p{L}])/giu;
/** Hours that fit a slot word (assumption 1 in docs/stage-4-decisions.md), shared boundaries allowed: "morning, 11 am to 12 pm". */
const SLOT_HOURS: Record<Slot, [number, number]> = { morning: [0, 12], afternoon: [12, 16], evening: [16, 23] };

const CLAUSE_BREAK = /[.,;!?।\n()–—]|(?<![\p{L}\p{M}])(?:but|lekin|magar|लेकिन|मगर|ஆனால்)(?![\p{L}\p{M}])/iu;
/** A refusal or unavailability in the same clause: the value named is not (clearly) the one wanted. */
const NEGATION = word(
  "not|\\p{L}+n't|dont|cant|wont|cannot|never|unable|unavailable|busy|skip|avoid|out\\s+of|away|nahin?|nhi|mat|bahar|नहीं|मत|बाहर|व्यस्त|வேண்டாம்|முடியாது|முடியல|இல்லை|கூடாது|மாட்டேன்|வராதீங்க|வராதீர்கள்",
);
/** A report of what already happened; kal/parso also mean yesterday / the day before yesterday. */
const PAST = word("yesterday|came|was|were|nobody|no\\s+one|tha|thi|(?:nahin?|aaye|aye|gaye|rahe|kiye)\\s+the|aaya|aaye|aayi|gaya|gaye|kiya|था|थी|थे|आया|आए|आये|गया|गए|किया|நேற்று");
/** "after tomorrow", "except morning", "a week from tomorrow": not that day or slot itself. "by"/"until" is. */
const OPEN_BEFORE = /(?<!\p{L})(?:after|before|except|from|since|other\s+than|any\s*(?:day|time)\s+but)\s+(?:the\s+)?$/iu;
const OPEN_AFTER = /^\s*(?:(?:ke|के)\s+(?:baad|pehle|agle|alawa|siva|बाद|पहले|अगले|अलावा|सिवा)|se(?!\p{L})|से(?![\p{L}\p{M}])|பிறகு|அப்புறம்|தவிர|முன்)/iu;
/** A customer changing their mind after naming a value ("tomorrow, no wait"). A second value is already a conflict. */
const BARE_NO = /^\s*(?:no|nope|no\s+no|no\s+wait|wait|nahin?|नहीं|இல்லை)\s*$/iu;

const FILLER = word("please|pls|plz|ok|okay|yes|only|in|the|at|on|haan|ji|ko|mein|me|हाँ|हां|जी|को|में|சரி|ஆம்");

interface Mention<T> {
  value: T;
  start: number;
  end: number;
}

/** Blanks a match with spaces so positions stay valid and nothing matches it twice. */
const blank = (text: string, re: RegExp) => text.replace(re, (m) => " ".repeat(m.length));
const has = (re: RegExp, text: string) => text.search(re) >= 0;

function mentions<T>(text: string, rules: Array<[T, RegExp]>): { found: Mention<T>[]; rest: string } {
  const found: Mention<T>[] = [];
  let rest = text;
  for (const [value, re] of rules) {
    for (const m of rest.matchAll(re)) found.push({ value, start: m.index, end: m.index + m[0].length });
    rest = blank(rest, re);
  }
  return { found, rest };
}

function clauses(text: string): Array<{ text: string; start: number; end: number }> {
  const out: Array<{ text: string; start: number; end: number }> = [];
  let at = 0;
  for (const part of text.split(new RegExp(`(${CLAUSE_BREAK.source})`, "iu"))) {
    out.push({ text: part, start: at, end: at + part.length });
    at += part.length;
  }
  return out;
}

export function readTemporal(sanitizedText: string, nowMs: number): TemporalReading {
  const text = blank(sanitizedText.normalize("NFC").replace(/’/g, "'").replace(/⟦[^⟧]*⟧/g, (m) => " ".repeat(m.length)), NOT_TEMPORAL);
  const parts = clauses(text);

  const unclear = (m: Mention<unknown>): boolean => {
    const clause = parts.find((c) => m.start >= c.start && m.start < c.end)!;
    if (has(NEGATION, clause.text) || has(PAST, clause.text)) return true;
    if (OPEN_BEFORE.test(text.slice(0, m.start)) || OPEN_AFTER.test(text.slice(m.end))) return true;
    return parts.some((c) => c.start >= m.end && BARE_NO.test(c.text));
  };
  const settle = <T>(found: Mention<T>[], other: boolean, contradicts: (v: T) => boolean): FieldReading<T> => {
    const first = found[0];
    if (!first) return { kind: "none", other };
    if (found.some((m) => m.value !== first.value) || found.some(unclear) || contradicts(first.value)) return { kind: "ambiguous" };
    return { kind: "explicit", value: first.value };
  };

  const d = mentions(text, DAYS);
  const weekdays = WEEKDAYS.flatMap((re, i) => (has(re, d.rest) ? [i] : []));
  const otherDay = has(OTHER_DAY, d.rest);
  const day = settle(d.found, otherDay || weekdays.length > 0, (v) => otherDay || weekdays.some((w) => w !== istWeekday(addDays(istDate(nowMs), DAY_OFFSET[v]))));

  const s = mentions(text, SLOTS);
  const clocks = [...text.matchAll(CLOCK)].map((m) => (m[1] ? (Number(m[1]) % 12) + (m[2]!.toLowerCase() === "p" ? 12 : 0) : 12));
  const otherSlot = has(OTHER_SLOT, s.rest);
  const slot = settle(s.found, otherSlot || clocks.length > 0, (v) => otherSlot || clocks.some((h) => h < SLOT_HOURS[v][0] || h > SLOT_HOURS[v][1]));
  const left = blank(mentions(d.rest, SLOTS).rest, FILLER);
  return { day, slot, bare: d.found.length + s.found.length > 0 && !/[\p{L}\p{N}]/u.test(left) };
}
