/**
 * Deterministic reading of discount / refund language (D4-9). Input is the SANITIZED text. Pure.
 *
 *   request - the customer clearly asks for one, or makes acceptance depend on it: the engine declines
 *             with the fixed no-promise reply, whatever recovery action the model proposed
 *   unclear - it is mentioned, but not clearly asked for (a status question, a past refund, a policy
 *             question): the engine does not start a payment or a return on the strength of it
 *   none    - not mentioned, or mentioned only to say it is not wanted
 *
 * Nothing here, and no reply that follows from it, ever offers a discount or refund.
 */
export type ConcessionReading = "request" | "unclear" | "none";

/** Whole words in any script (\b is ASCII-only). */
const word = (alternatives: string) => `(?<![\\p{L}\\p{M}\\p{N}])(?:${alternatives})(?![\\p{L}\\p{M}\\p{N}])`;
const any = (...patterns: string[]) => new RegExp(patterns.map(word).join("|"), "iu");
const every = (...patterns: string[]) => new RegExp(patterns.map(word).join("|"), "giu");
/** One intervening word, used as `${W}{0,3}`. */
const W = "(?:[\\p{L}\\p{M}\\p{N}%']+\\s+)";

const TOPIC =
  "(?:discounts?|refunds?|refundable|cash\\s?back|compensation|free\\s+delivery|money\\s+back|\\d+\\s?%\\s?off|(?:paise|paisa)\\s+(?:wapas|vapas)|chhoot" +
  // छूट गई / छूट गया means "was missed", not a discount.
  "|छूट(?!\\s+(?:ग|जा))|डिस्का[उऊ](?:ं|न्)ट|र[िी]फ(?:ं|न्|ण्)ड|कैशबैक|मुआवजा|(?:पैसे|पैसा)\\s+वापस" +
  "|(?:தள்ளுபடி|டிஸ்கவு(?:ண்|ன்)ட|ர[ிீ]ஃ?ப(?:ண்|ன்)ட|கேஷ்பேக்)[\\p{L}\\p{M}]*|பண(?:ம்|த்தை)[\\p{L}\\p{M}]*\\s+திரு(?:ப்ப|ம்ப)[\\p{L}\\p{M}]*)";

/** Demands that need no topic word: money returned, or the price brought down. */
const DIRECT = any(
  "(?:refund|compensate)\\s+(?:me|us|it|(?:my|the|full)\\s+(?:money|amount|payment))",
  "return\\s+my\\s+money|(?:give|want|need)\\s+my\\s+money\\s+back",
  `(?:reduce|lower|decrease|waive|slash)\\s+${W}{0,3}?(?:price|cost|amount|rate|charges?|fees?|bill)`,
  `(?:money|rs|rupees?)\\s+off|(?:₹|rs\\.?)\\s*\\d+\\s+off|make\\s+${W}{0,2}?cheaper`,
  `(?:kuch|thoda|price|daam|rate|amount|bill)\\s+${W}{0,1}?(?:kam|less|reduce)\\s+(?:kar\\p{L}*|kijiye)`,
  `(?:कुछ|थोडा|दाम|कीमत|रेट|बिल)\\s+${W}{0,1}?कम\\s+(?:कर[\\p{L}\\p{M}]*|कीजिए)`,
  `விலை[\\p{L}\\p{M}]*\\s+${W}{0,2}?குறை(?:க்க|த்து|யுங்கள்)[\\p{L}\\p{M}]*`,
);

/** "the discount wala parcel": describes the item. */
const DESCRIPTION = every(`${TOPIC}\\s+(?:wal[aei]|वाल[ाेी])`);

/** "won't take it without a discount", "discount nahi doge to…": a demand, although it contains a negation. */
const CONDITION = any(
  `(?:not|\\p{L}+n'?t)\\s+${W}{0,4}?without\\s+${W}{0,1}?${TOPIC}`,
  `if\\s+${W}{0,5}?${TOPIC}`,
  `(?:agar|अगर)\\s+${W}{0,3}?${TOPIC}`,
  `(?:bina|बिना)\\s+${TOPIC}\\s+${W}{0,2}?(?:nahin?|नहीं)`,
  `${TOPIC}\\s+(?:ke\\s+bina|के\\s+बिना)\\s+${W}{0,2}?(?:nahin?|नहीं)`,
  `${TOPIC}\\s+(?:nahin?|नहीं)\\s+${W}{0,1}?(?:to|तो)`,
  `${TOPIC}\\s+இல்லாமல்\\s+${W}{0,2}?(?:மாட்டேன்|வேண்டாம்)`,
);
/** "no discount, no delivery": a demand split over two clauses, so it is read on the whole message. */
const NO_DEAL = any(`no\\s+${TOPIC}\\s*,?\\s*(?:then\\s+)?no\\s+(?:delivery|deal|order|parcel|payment)`);
/** "if there is no discount, that is fine": accepted, also over two clauses. */
const ACCEPTED = every(
  `(?:no|without)\\s+(?:a\\s+|any\\s+)?${TOPIC}\\s*,?\\s*${W}{0,3}?(?<!not\\s)(?:fine|ok|okay|no\\s+problem|alright)`,
  `${TOPIC}\\s+(?:nahin?|नहीं)\\s*,?\\s*${W}{0,3}?(?:koi\\s+baat\\s+nahin?|कोई\\s+बात\\s+नहीं|(?:theek|thik|ठीक)(?!\\s+(?:nahin?|नहीं)))`,
);
/** "if the discount is already applied" is a condition on the past, not a demand. */
const ALREADY = any("already|applied");
/** Refused mentions, removed before looking for a request. */
const REFUSED = every(
  `(?:do\\s+not|don'?t|didn'?t)\\s+(?:want|need|give|ask\\s+for)\\s+${W}{0,2}?${TOPIC}(?:\\s+or\\s+${TOPIC})?`,
  `(?:do\\s+not|don'?t|never)\\s+(?:please\\s+|just\\s+)?(?:\\p{L}+\\s+(?:or|and)\\s+)?refund(?:\\s+(?:me|it|my\\s+money))?`,
  `(?<!why\\s)(?:no|not\\s+a|without)\\s+(?:need\\s+(?:for|of)\\s+)?(?:a\\s+|any\\s+)?${TOPIC}(?!\\s*\\?)`,
  `${TOPIC}\\s+(?:nahin?|नहीं)\\s*,?\\s*(?:(?!${TOPIC})${W})?(?:chahi?ye|chahie|चाहिए)`,
  `${TOPIC}\\s+(?:ki|की)\\s+(?:koi\\s+|कोई\\s+)?(?:zaroorat|zarurat|jarurat|jaroorat|जरूरत)\\s+(?:nahin?|नहीं)`,
  `${TOPIC}\\s+(?:mat|मत)(?:\\s+(?:do|dena|दो|देना))?`,
  `${TOPIC}\\s+${W}{0,1}?(?:வேண்டாம்|தேவையில்லை|தேவை\\s+இல்லை)`,
);
/** Already settled. A plain "I want / give me ..." still counts: "it came late, I want a refund". */
const SETTLED = any(
  "already|applied|received|arrived|came|got|promised",
  "mil\\s+(?:gaya|gayi|chuka)|aa\\s+gaya|मिल\\s+(?:गया|गई|चुका|चुकी)|आ\\s+गया",
  "கிடைத்த(?:து|ுவிட்டது)|வந்துவிட்டது",
);
const OTHER_ORDER = any("(?:other|last|previous|old|doosre|dusre|pichhle|pichle|दूसरे|पिछले)\\s+(?:order|ऑर्डर)|(?:வேறு|முந்தைய)\\s+ஆர்டர்[\\p{L}\\p{M}]*");
const PLAIN_ASK = any(`(?:(?:i|we)\\s+(?:want|need|demand)|give\\s+(?:me|us))\\s+(?:a\\s+|my\\s+|some\\s+|full\\s+|the\\s+)?${TOPIC}`);
const ASK = any(
  `(?:give|want|need|process|issue|get|offer|demand|asking\\s+for|any|is\\s+there|like)\\s+(?:(?!(?:it|because|item|parcel|order|on|for)\\s)${W}){0,3}${TOPIC}`,
  `${TOPIC}\\s+(?:and|then)\\s+i(?:'?ll|\\s+will)`,
  `(?:can|could|may)\\s+(?:i|we)\\s+have\\s+${W}{0,2}?${TOPIC}`,
  `(?:do|dijiye|दो|दीजिए)\\s+${TOPIC}`,
  `${TOPIC}\\s+${W}{0,2}?(?:do|do?ge|dijiye|dena|de\\s*do|chahiye|chahie|chaiye|mile|mileg[ai]|mil\\s+(?:jaye|sakta|jayega)|kar\\s*do|karo|kar\\s+sakt[ei]|kijiye)`,
  `${TOPIC}\\s+${W}{0,2}?(?:दो|दोगे|दे\\s+दो|दीजिए|दीजिये|देना|चाहिए|मिले|मिलेगा|मिलेगी|मिल\\s+(?:जाए[\\p{L}\\p{M}]*|सकती|सकता)|कर\\s+दो|करो|करें|कीजिए)`,
  `${TOPIC}\\s+${W}{0,2}?(?:வேண்டும்|வேணும்|தாருங்கள்|தாங்க|கொடுங்கள்|கொடுங்க|கிடைக்குமா|தருவீர்களா|(?:தர|கொடுக்க)\\s+முடியுமா|(?:தந்தா|கொடுத்தா|கிடைத்தா|இருந்தா)ல்)`,
);
const PLEASE = "(?:please|pls|plz)?";
/** The whole message is the topic: "refund please". */
const BARE = new RegExp(`^\\s*${PLEASE}\\s*${TOPIC}\\s*${PLEASE}\\s*[?.!]*\\s*$`, "iu");
const MENTION = any(TOPIC);
const CLAUSE = /(?<=[.,;!?।\n])|(?<![\p{L}\p{M}])(?:but|lekin|magar|लेकिन|मगर|ஆனால்)(?![\p{L}\p{M}])/iu;

/** One space or newline per run (bounds regex work), and no nukta: ज़ and ज are typed interchangeably. */
const tidy = (t: string) => t.normalize("NFC").replace(/\u093C/g, "").replace(/’/g, "'").replace(/⟦[^⟧]*⟧/g, " ").replace(/\s+/g, (m) => (m.includes("\n") ? "\n" : " ")).trim();

export function readConcession(sanitizedText: string): ConcessionReading {
  const text = tidy(sanitizedText).replace(DESCRIPTION, " ");
  if (BARE.test(text) || NO_DEAL.test(text)) return "request";
  let reading: ConcessionReading = "none";
  for (const clause of text.replace(ACCEPTED, " ").split(CLAUSE)) {
    if (CONDITION.test(clause) && !ALREADY.test(clause)) return "request";
    const rest = clause.replace(REFUSED, " ");
    if (DIRECT.test(rest) && !SETTLED.test(rest) && !OTHER_ORDER.test(rest)) return "request";
    if (!MENTION.test(rest)) continue;
    if (!OTHER_ORDER.test(rest) && (PLAIN_ASK.test(rest) || (!SETTLED.test(rest) && ASK.test(rest)))) return "request";
    reading = "unclear";
  }
  return reading;
}
