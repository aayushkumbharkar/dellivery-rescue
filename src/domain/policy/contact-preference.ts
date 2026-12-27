/**
 * What a customer says about being contacted (owner policy 2). Deterministic, no model. One reading
 * of the text serves both the preferences here and the opt-out detection in stop.ts:
 *
 *   no_call    "Don't call me [before 5 pm]"             phone calls only: chat recovery goes on
 *   hold       "Don't message / contact me until 5 pm"   no message sent first until that time; a time we
 *              cannot read gives a hold with no end (until null), and the customer is asked for it
 *   no_channel "Don't message me on WhatsApp"            that channel only
 *   frequency  "Don't message me so much"                asked how often; not a refusal
 *   permanent  "Don't message me", "Stop messaging me now", "Don't contact me by phone or message"
 *              an opt-out: never returned as a preference, see refusesMessages
 *
 * When calls and messages are refused together, the message meaning wins: missing a request for
 * silence is the worse mistake. Only the words of the wish are consumed; `rest` is what remains of
 * the message ("deliver tomorrow evening"), or null when nothing meaningful does.
 */
import { addDays, istDate, istWeekday } from "../time/ist";

/** `until` null: no end is known. For a hold it stands until the customer names one or lifts it (owner decision 6). */
export type ContactPreference =
  | { kind: "no_call"; until: number | null }
  | { kind: "hold"; until: number | null }
  | { kind: "no_channel"; code: Channel; until: number | null }
  | { kind: "frequency"; code: Frequency; until: null };
export type Channel = "whatsapp" | "sms" | "email";
export type Frequency = "unclear" | "daily" | "weekly" | "important_only";
/** What we asked in the last reply: its answer may be a bare "5 pm" or "once a day". */
export type AskedWish = "hold_end" | "frequency";
export interface PreferenceReading {
  preferences: ContactPreference[];
  rest: string | null;
}

const L = "(?<![\\p{L}\\p{M}\\p{N}])";
const R = "(?![\\p{L}\\p{M}\\p{N}])";
const re = (s: string, flags = "iu") => new RegExp(`${L}(?:${s})${R}`, flags);
const any = (...s: string[]) => `(?:${s.join("|")})`;

// ================================================================ time words

const NUM_EN = "(?:\\d{1,3}|half\\s+an?|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|several|a\\s+few|few|some|a\\s+couple\\s+of)";
const UNIT_EN = "(?:minutes?|mins?|hours?|hrs?|days?|weeks?|months?|years?|time)";
const SPAN_EN = `(?:(?:the\\s+)?next\\s+)?${NUM_EN}\\s*${UNIT_EN}(?:\\s+(?:later|from\\s+now))?`;
const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const DATE_EN = `(?:\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}|${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?|\\d{1,2}(?:st|nd|rd|th))`;
const CLOCK = `\\d{1,2}(?:[:.]\\d{2})?(?:\\s*[ap]\\.?\\s?m\\b\\.?|\\s*o'?clock)?(?!\\s*(?:st|nd|rd|th|${UNIT_EN}|${MONTH})(?![a-z]))`;
const WEEKDAY_EN = "(?:sun|mon|tues|wednes|thurs|fri|satur)day";
const PART_EN = "(?:noon|midnight|morning|afternoon|evening|night|tonight)";
const ATOM = any("day\\s+after\\s+tomorrow", "tomorrow", "today", "next\\s+week", PART_EN, WEEKDAY_EN, DATE_EN, CLOCK);
const WHEN_EN = `${ATOM}(?:\\s*,?\\s+(?:(?:in|at|on|by)\\s+)?(?:the\\s+)?${ATOM})*`;
const UNTIL_EN = `(?:until|till|til|before|unless\\s+it'?s\\s+after)\\s+(?:it'?s\\s+)?(?:the\\s+)?${any(SPAN_EN, WHEN_EN)}`;
const FOR_EN = `for\\s+(?:${SPAN_EN}|now|today|(?:the\\s+)?(?:rest\\s+of\\s+)?the\\s+(?:day|week))`;
const NOW_EN = "(?:right\\s+now|now|immediately)";
const FREE = "[^.,;!?।\\n]{1,60}";
/** Any other phrase that names a time: "for the whole weekend", "over the weekend", "in office hours", "late at night". */
const TIME_NOUN = `(?:seconds|minutes|hours?|days?|nights?|weeks?|weekends?|weekdays?|months?|years?|mornings?|afternoons?|evenings?|while|work|office|school|college|lunch|dinner|breakfast|sleep|holidays?|meetings?|${WEEKDAY_EN}s?|${MONTH})`;
const SOME_TIME = `(?:for|over|during|through|throughout|within|in|at|on|this|next|late|early)\\s+(?!all\\s+time|(?:the\\s+)?(?:rest|remainder)\\s+of\\s+(?:my|the)\\s+life)(?:[^\\s.,;!?।]+\\s+){0,4}?${TIME_NOUN}(?:\\s+(?:hours|time|days))?`;
const QUIET_EN = any(
  "today",
  "tonight",
  "tomorrow",
  "this\\s+(?:morning|afternoon|evening|week)",
  "at\\s+(?:the\\s+moment|night|this\\s+time)",
  "in\\s+the\\s+(?:morning|afternoon|evening)",
  `on\\s+(?:${WEEKDAY_EN}s?|(?:the\\s+)?weekends?)`,
  `(?:after|between)\\s+(?:the\\s+)?(?:${CLOCK}|${PART_EN})(?:\\s+(?:and|to)\\s+${CLOCK})?`,
  SOME_TIME,
  // "... when I already told you" is a complaint, not a time.
  `(?:while|during|when(?:ever)?|as\\s+long\\s+as|so\\s+long\\s+as)\\s+(?!(?:i|we)(?:'ve|\\s+have)?\\s+(?:already|clearly|said|told|asked|never|did)${R})${FREE}`,
);
/** "after today", "from now on": the start of a silence with no end. */
const FOREVER_EN = `(?:after\\s+(?:today|tomorrow|this|that|${WEEKDAY_EN}|${DATE_EN})|from\\s+(?:now|today)(?:\\s+on(?:wards?)?)?(?!\\s+(?:until|till|til|to)${R})|forever)`;
const OR_EVER = "(?:\\s*,?\\s*(?:or|and)\\s+(?:ever|never)(?:\\s+again)?)";

const WORD_HI = "(?:ek|do|teen|cha+r|pa+nch|chh?[ea]h?|sa+t|a+th|nau|das|gya+rah|ba+rah|pandrah|bees|tees)";
const NUM_HI = `(?:\\d{1,3}|${WORD_HI}|kuch)`;
const UNIT_HI = "(?:minutes?|mins?|ghant[ae]|hours?|din|days?|haft[ae]|weeks?|mahin[ae])";
const WD_HI = "(?:(?:ravi|som|mangal|budh|guru|brihaspati|veer|shukra|shani)[vw]a+r|it[vw]a+r|(?:sun|mon|tues|wednes|thurs|fri|satur)day)";
const DAY_HI = `(?:aaj|kal|parso|${WD_HI})`;
const PART_HI = "(?:subah|savere|dopahar|sh?a+m|raat)";
const NUM_CLOCK_HI = `(?:ke\\s+)?(?:\\d{1,2}(?:[:.]\\d{2})?|${WORD_HI})\\s*(?:baje|bje|pm|am)`;
const HI_TIME = {
  until: `(?:(?:${any(DAY_HI, PART_HI, NUM_CLOCK_HI)}(?:\\s+ko)?\\s+)*(?:${any(DAY_HI, PART_HI, NUM_CLOCK_HI)}|(?:agle\\s+)?${NUM_HI}\\s*${UNIT_HI})\\s+(?:tak|(?:se|ke)\\s+pehle)|${any(PART_HI, NUM_CLOCK_HI)}\\s+ke\\s+baad|jab\\s+tak\\s+${FREE})`,
  bare: `(?:(?:agle\\s+)?${NUM_HI}\\s*${UNIT_HI}|${DAY_HI}(?:\\s+${PART_HI})?(?:\\s+ko)?|${PART_HI}(?:\\s+ko)?|abhi|fil?haa?l)`,
  forever: `(?:${DAY_HI}\\s+ke\\s+baad|(?:ab|aaj|aage)\\s+se)`,
  fill: "(?:\\s+(?:mujhe|mujhko|mujhse|humko|hume|hamein|aap|tum|ji|please|plz|koi|bhi))*",
};
const WORD_DEV = "(?:एक|दो|तीन|चार|पाँच|पांच|छह|छः|छे|सात|आठ|नौ|दस|ग्यारह|बारह|पंद्रह|बीस|तीस)";
const NUM_DEV = `(?:\\d{1,3}|${WORD_DEV}|कुछ)`;
const UNIT_DEV = "(?:मिनट|घंटे|घंटा|घण्टे|दिन|हफ़्ते|हफ्ते|हफ़्ता|हफ्ता|महीने|महीना)";
const DAY_DEV = "(?:आज|कल|परसों|रविवार|इतवार|सोमवार|मंगलवार|बुधवार|गुरुवार|बृहस्पतिवार|शुक्रवार|शनिवार)";
const PART_DEV = "(?:सुबह|दोपहर|शाम|रात)";
const NUM_CLOCK_DEV = `(?:के\\s+)?(?:\\d{1,2}(?:[:.]\\d{2})?|${WORD_DEV})\\s*बजे`;
const DEV_TIME = {
  until: `(?:(?:${any(DAY_DEV, PART_DEV, NUM_CLOCK_DEV)}(?:\\s+को)?\\s+)*(?:${any(DAY_DEV, PART_DEV, NUM_CLOCK_DEV)}|(?:अगले\\s+)?${NUM_DEV}\\s*${UNIT_DEV})\\s+(?:तक|(?:से|के)\\s+पहले)|${any(PART_DEV, NUM_CLOCK_DEV)}\\s+के\\s+बाद|जब\\s+तक\\s+${FREE})`,
  bare: `(?:(?:अगले\\s+)?${NUM_DEV}\\s*${UNIT_DEV}|${DAY_DEV}(?:\\s+${PART_DEV})?(?:\\s+को)?|${PART_DEV}(?:\\s+को)?|अभी|फिलहाल)`,
  forever: `(?:${DAY_DEV}\\s+के\\s+बाद|(?:अब|आज|आगे)\\s+से)`,
  fill: "(?:\\s+(?:मुझे|मुझको|मुझसे|हमें|हमको|आप|तुम|जी|कृपया|कोई|भी))*",
};
const DAY_TA = "(?:இன்று|நாளை|(?:ஞாயிறு|திங்கள்|செவ்வாய்|புதன்|வியாழன்|வெள்ளி|சனி)(?:க்கிழமை)?)";
const PART_TA = "(?:காலை|மதியம்|மாலை|இரவு)";
const NUM_TA = "(?:\\d{1,3}|ஒரு|இரண்டு|மூன்று|நான்கு|நாலு|ஐந்து|அஞ்சு|ஆறு|ஏழு|எட்டு|ஒன்பது|பத்து|பதினொன்று|பன்னிரண்டு)";
const UNIT_TA = "(?:நிமிடம்|நிமிடங்கள்|மணி\\s*நேரம்|நாள்|நாட்கள்|வாரம்|மாதம்)";
const TA_TIME = {
  until: `(?:(?:${any(DAY_TA, PART_TA)}\\s+)*(?:\\d{1,2}(?:[:.]\\d{2})?\\s*(?:மணிக்கு\\s+(?:முன்(?:பு|னர்|னாடி)?|மேல்|பிறகு)|மணி\\s+வரை)|${NUM_TA}\\s*${UNIT_TA}\\s+வரை|${any(DAY_TA, PART_TA)}\\s+வரை))`,
  bare: `(?:${NUM_TA}\\s*${UNIT_TA}|${DAY_TA}(?:\\s+${PART_TA})?|இப்போது|இப்போ|இப்ப|இன்னைக்கு|இன்றைக்கு)`,
  forever: "(?:இனி(?:மேல்)?|இன்றிலிருந்து)",
  fill: "(?:\\s+(?:எனக்கு|என்னை|நீங்கள்|நீங்க|தயவுசெய்து))*",
};

// ================================================================ refusals

/** "don't ring the bell", "don't call it off", "don't text my neighbour" refuse something else. */
const NOT_ME =
  "(?!\\s+(?:the(?!\\s+(?:whole|entire|full|rest|next)\\s)|it|off|out|a|an|him|her|them|his|their|your|our|that|those|(?:this|my)(?!\\s+(?:number|phone|mobile|week|weekend|month|year|morning|afternoon|evening|sunday|monday|tuesday|wednesday|thursday|friday|saturday))|any(?:one|body)|some(?:one|body)|door\\w*|bell|neighbou?rs?|security|guards?|support|people|names|sir|madam)" +
  `${R})`;
const ME = `(?:\\s+(?:me|us)${NOT_ME}|(?!\\s+(?:me|us)${R})${NOT_ME})`;
const NOUN = "(?:messages?|msgs?|texts?|sms|reminders?)";
const SENDS = (send: string) => `${send}(?:\\s+(?:me|us))?(?:\\s+(?:any|more|these|your|further|(?:so|too|this|that)\\s+many))*\\s+(?:${NOUN}|anything)(?:\\s+to\\s+(?:me|us))?`;
const TAIL = "(?:\\s*(?:again|any\\s?more|at\\s+all|ever|please|pls|plz))*";
/** "... and message me instead" asks for messages. */
const NOT_ASKED = "(?!(?:\\s+(?:me|us))?\\s+(?:instead|here|only|on\\s+(?:chat|whatsapp)))";
const MEDIUM = "(?:phone(?:\\s+calls?)?|calls?|mobile|messages?|msgs?|texts?|sms|whatsapp|chat|e-?mail)";
const BY = `(?:\\s+(?:by|on|over|via|through)\\s+(?:the\\s+|a\\s+|my\\s+)?${MEDIUM}(?:\\s*(?:,|/|or|and|nor)\\s*(?:(?:by|on|over|via|through)\\s+)?${MEDIUM})*)`;
const ON_THIS = "(?:\\s+on\\s+(?:this|my)(?:\\s+(?:number|phone|mobile))?)?";

function englishWhat(call: string, msg: string, send: string): string {
  const verb = any(call, msg, "disturb(?:ing)?");
  const item = any(`${verb}${ME}`, SENDS(send));
  const next = `${item}${NOT_ASKED}`;
  const or = "\\s*(?:/|or(?:\\s+even)?|nor|and)\\s*";
  return any(
    `${verb}(?:\\s*,\\s*${verb})+\\s*,?${or}${next}`, // "call, text or message me": one object for all
    `${item}(?:\\s*,\\s*${item})+\\s*,?${or}contact(?:ing)?${ME}`, // "call me, text me or contact me"
    `${item}(?:${TAIL}${or}${next})*`,
  );
}
/** "stop" as an emphatic word, not the end of "bus stop". */
const STOP = "(?<!(?:bus|metro|tram|train|auto|rickshaw|truck|last|next|first|final|the|a|this|that)[\\s-]+)(?:stop|quit)";
const POLITE = "(?:(?:please|pls|plz|kindly)\\s+)?";
const LEAD = `(?:(?<b1>${any(UNTIL_EN, FOR_EN)}),?\\s+)?`;
/** "stop messaging me before I call the police" sets no time. */
const NOT_A_THREAT = "(?!(?:i|we)(?:'ll|\\s+(?:will|shall|have\\s+to|am\\s+going\\s+to))?\\s+(?:call|complain|report|block|sue|file|contact|inform|lose|get\\s+(?:angry|mad)|go\\s+to|take)\\b)";
const SOFT = any(UNTIL_EN, FOR_EN, QUIET_EN, `(?:until|till|til)\\s+${FREE}`, `before\\s+${NOT_A_THREAT}${FREE}`);
/** After a comma or dash a time belongs to the wish only if nothing follows it: "..., until 5 pm", not "..., tomorrow deliver". */
const CLAUSE_END = "(?=\\s*(?:$|[.,;!?।\\n]))";
const AFTER = (bound: string) => `${TAIL}(?:\\s+(?:(?<forever>${FOREVER_EN})|(?<b2>${bound}))|\\s*[.,;–—-]\\s*(?<b3>${UNTIL_EN})${CLAUSE_END})?(?<ever>${OR_EVER})?${TAIL}`;

const DONT = re(
  `${LEAD}(?:${STOP}[\\s,–-]+)?${POLITE}(?:don'?t|do\\s*not|never)(?:\\s+(?:you|ever|even))?\\s+(?<what>${englishWhat("(?:call|phone|ring)", "(?:message|msg|text|contact|whatsapp)", "send")})(?<by>${BY})?${ON_THIS}${AFTER(any(SOFT, NOW_EN))}`,
  "giu",
);
// "Stop messaging me now" means from now on; "... until 5 pm" is still a hold.
const STOP_DOING = re(
  `${LEAD}${POLITE}${STOP}\\s+(?<what>${englishWhat("(?:calling|phoning|ringing)", "(?:messaging|texting|contacting|whatsapping)", "sending")}|(?:(?:all|the|these|your|any)\\s+)+(?:calls|${NOUN})|calls|messages|msgs|texts|sms|reminders)(?<by>${BY})?${ON_THIS}(?:\\s+(?<now>${NOW_EN}))?${AFTER(SOFT)}`,
  "giu",
);
/** "Leave me alone", "remove my number", "stop bothering me" (owner decision 5); see saidToUs. */
const ALONE = re(
  `(?<what>leave\\s+(?:me|us)\\s+alone|(?:remove|delete|erase)\\s+(?:my|this)\\s+(?:(?:phone|mobile|contact)\\s+)?(?:number|no|contact|details)(?:\\s+from\\s+(?:your|the|this)\\s+(?:\\S+\\s+)?(?:list|lists|system|database|db|records?|data))?(?!\\s+(?:from|and|on|in|with|as|because)${R})|take\\s+(?:me|my\\s+number)\\s+off\\s+(?:your|the|this)\\s+list|(?:stop|quit)\\s+(?:bothering|spamming|disturbing|harassing|pestering|annoying)(?:\\s+(?:me|us))?|(?:please\\s+)?(?:do\\s+)?not\\s+(?:message|text|contact)\\s+(?:me|us))${AFTER(any(SOFT, NOW_EN))}`,
  "giu",
);
const PHONE_CALL = "(?:phone\\s+)?calls?";
const NO_NOUN = re(
  `(?<!(?:got|get|getting|received|had|have|has|were|was|is|are|with|made)\\s+)no\\s+(?:more\\s+)?(?<what>${any(PHONE_CALL, NOUN)}(?:\\s*(?:/|or|and|,)\\s*(?:no\\s+)?(?:more\\s+)?${any(PHONE_CALL, NOUN)})*)(?!\\s+(?:received|came|come|coming|from|yet|was|were|has|have|had|got|till\\s+now|until\\s+now|so\\s+far))${AFTER(any(SOFT, NOW_EN))}`,
  "giu",
);
const CHANNEL = any(PHONE_CALL, NOUN);
const MORE = "(?:(?:any|more|your|these|further|to|get|receive)\\s+)*";
/** "I don't want any messages", "I don't want to be contacted". */
const DONT_WANT = re(
  `(?<!(?:if|you|they|he|she|who)\\s+)(?:don'?t|do\\s*not|never)\\s+(?:want|need|wish)\\s+(?<what>${MORE}${CHANNEL}(?:\\s*(?:/|,|or|and|nor)\\s*${MORE}${CHANNEL})*|(?:(?:you|anyone|them)\\s+)?to\\s+(?:be\\s+(?:called|contacted|messaged|texted|disturbed)|${englishWhat("(?:call|phone|ring)", "(?:message|msg|text|contact|whatsapp)", "send")}))(?<by>${BY})?${ON_THIS}${AFTER(any(SOFT, NOW_EN))}`,
  "giu",
);
const VERB_ME = "(?:call|phone|message|msg|text|contact)(?:\\s+me)?";
const NEITHER = re(
  `(?<!(?:you|they|he|she|it|guys?|drivers?|couriers?|people|agents?)\\s+)neither\\s+(?<what>${VERB_ME}\\s+nor\\s+${VERB_ME}|${CHANNEL}\\s+nor\\s+${CHANNEL}(?=\\s+please))${AFTER(any(SOFT, NOW_EN))}`,
  "giu",
);

const HI_DO = "(?:mat|na)\\s+(?:karo|kro|kr|karna|krna|karein|krein|kare|kijiye|kijie|kijiyega|kariye|kariyega|bhejo|bhejna|bheje|bhejein|bhejiye|bhejiyega|do|dena)";
const HI_END = "band\\s+(?:karo|kro|karna|karein|kijiye|ka?r\\s*do|ka?r\\s+dijiye)";
const HI_NOT_WANTED = "(?:nahi+n?|nhi|nai)\\s+(?:chahiye|chahie|chaiye|chaahiye)";
const DEV_DO = "(?:मत|न|ना)\\s+(?:करो|करना|करें|करे|कीजि[एय]े?|कीजि[एय]े?गा|करि[एय]े?|भेजो|भेजना|भेजें|भेजे|भेजि[एय]े?|भेजि[एय]े?गा)";
const DEV_END = "बंद\\s+(?:करो|करना|करें|कीजि[एय]े?|कर\\s*(?:दो|दें|दे|दीजि[एय]े?))";
const DEV_NOT_WANTED = "(?:नहीं|नही)\\s+चाहि[एय]े?";
const TA_NO = "(?:வேண்டாம்|வேணாம்|வேண்டா|கூடாது)";
/** What may stand between the noun and the refusal: "message abhi mat karo", "message shaam tak mujhe mat bhejo". */
const NUMERAL = "\\d{1,2}(?:[:.]\\d{2})?";
const MID_HI = `(?<mid>(?:\\s+(?:${NUMERAL}|${WORD_HI}|${DAY_HI}|${PART_HI}|mujhe|mujhko|hume|hamein|ab|abhi|fil?haa?l|aur|bhi|please|plz|pls|itn[aei]|bahut|[zj]yada|roz|ba+r|ke|ki|liye|me|mein|ko|se|is|iss|agle|poore|pure|kuch|thodi|der|tak|pehle|din|haft[ae]|mahin[ae]|ghant[ae]|minutes?|hours?|days?|baje|bje|pm|am|office|work|time|diwali|holi|eid)){0,6})`;
const MID_DEV = `(?<mid>(?:\\s+(?:${NUMERAL}|${WORD_DEV}|${DAY_DEV}|${PART_DEV}|${UNIT_DEV}|मुझे|मुझको|हमें|अब|अभी|फिलहाल|और|भी|कृपया|प्लीज|इतन[ेाी]|बहुत|ज़्यादा|ज्यादा|ज़्यादा|रोज़?|बार|के|लिए|में|को|से|इस|अगले|पूरे|कुछ|थोड़ी|थोड़ी|देर|तक|पहले|बजे|दिवाली)){0,6})`;
const MID_TA = `(?<mid>(?:\\s+(?:${NUMERAL}|எனக்கு|தயவுசெய்து|இனி|இவ்வளவு|அடிக்கடி|தினமும்|கொஞ்ச|கொஞ்சம்|இந்த|ஒரு|(?:இன்று|இன்னைக்கு|இன்றைக்கு|நாளை|காலை|மதிய|மாலை|இரவ|மணி|நேர|நிமிட|நாள்|நாட்|வார|மாத|இப்போ|இப்ப|வரை)[\\p{L}\\p{M}]*)){0,5})`;
/** "मुझे फोन नहीं चाहिए" may be about the phone that was ordered. */
const THE_PRODUCT = /(?:phone|fone|फ\u093c?ोन|ஃபோன்|போன்)\s+(?:nah|nhi|nai|नही|வேண)/iu;
const listOf = (word: string, or: string) => `${word}(?:\\s*(?:${or}|or|and|/|,)\\s*${word})*`;
const LOCAL_CORE: Array<[string, typeof HI_TIME]> = [
  [`(?<what>${listOf("(?:(?:phone\\s+)?(?:calls?|phone|fone)|messages?|msgs?|sms|contact|sampark)", "ya|aur")})${MID_HI}\\s+(?:ven[ad]?a+m|${HI_DO}|(?:(?:karna|bhejna)\\s+)?${HI_END}|${HI_NOT_WANTED})(?!\\s+to${R})`, HI_TIME],
  [`(?<what>${listOf("(?:फ़ोन|फोन|कॉल|एसएमएस|मै?े?सेज|संदेश|संपर्क)", "या|और")})${MID_DEV}\\s+(?:${DEV_DO}|(?:(?:करना|भेजना)\\s+)?${DEV_END}|${DEV_NOT_WANTED})(?!\\s+तो${R})`, DEV_TIME],
  [
    `(?:(?<what>${listOf("(?:கால்|ஃபோன்|போன்|மெசேஜ்|செய்தி)", "அல்லது")})${MID_TA}\\s+(?:(?:செய்ய|பண்ண|அனுப்ப)\\s*)?(?:${TA_NO})|(?<what2>மெசேஜ்|மெசேஜை|செய்தி|கால்|ஃபோன்|போன்)\\s+(?:நிறுத்துங்கள்|நிறுத்துங்க|நிறுத்து|அனுப்பாதே|பண்ணாதே|(?:அனுப்புவதை|செய்வதை|பண்ணுவதை)\\s+(?:நிறுத்துங்கள்|நிறுத்துங்க|நிறுத்தவும்|நிறுத்து)|செய்யாதீர்கள்|பண்ணாதீங்க|பண்ணாதீர்கள்|அனுப்பாதீர்கள்|அனுப்பாதீங்க)|(?<calls>அழைக்க\\s*${TA_NO}|அழைக்காதீர்கள்)|தொடர்பு\\s+கொள்ள\\s*${TA_NO})`,
    TA_TIME,
  ],
];
const LOCAL = LOCAL_CORE.map(([core, t]) => re(`(?:(?:(?<forever>${t.forever})|(?<b1>${any(t.until, t.bare)}))${t.fill}\\s+)?${core}(?:\\s+(?<b2>${t.until}|${t.bare}${CLAUSE_END})|\\s*[,–—-]\\s*(?<b3>${t.until})${CLAUSE_END})?`, "giu"));
const PATTERNS = [DONT, STOP_DOING, DONT_WANT, NEITHER, NO_NOUN, ALONE, ...LOCAL];

const MSG_WORD = /alone|remove|delete|erase|\boff\b|bother|spam|harass|pester|annoy|messag|msg|text|contact|whatsapp|send|sms|reminder|disturb|sampark|एसएमएस|मै?े?सेज|संदेश|संपर्क|மெசேஜ்|மெசேஜ|செய்தி/iu;
const WRITTEN = /messages?|msgs?|texts?/iu;
const NARROWS = /^(?:contact|disturb)/iu;

/** Conditions and complaints, not wishes: "if you don't call me", "the driver never calls". */
const CONTACT_VERB = "(?:call|phone|ring|message|msg|text|contact)(?:s|ed|ing)?(?:\\s+(?:me|us))?";
const LEAVING = `(?:(?:stop|quit)\\s+(?:(?:all|the|these|your|any)\\s+)*(?:(?:sending|messaging|texting|contacting|whatsapping|calling|phoning)(?:\\s+(?:me|us|any|more|your|these|the|${NOUN}))*|calls?|${NOUN})|unsubscribe(?:\\s+me)?|opt(?:ing)?[\\s-]?out)`;
const NOT_A_WISH = [
  re(`(?:if|unless|why|when|because|since|agar)\\s+(?:(?:you|they|he|she|the|your|driver|courier|rider|guys?|boy|agent|delivery|do|does|did)\\s+){0,4}(?:don'?t|do\\s*not|doesn'?t|does\\s*not|didn'?t|did\\s*not|never)(?:\\s+you)?\\s+${CONTACT_VERB}`, "giu"),
  re(`(?:they|he|she|i|we|nobody|who)\\s+(?:don'?t|do\\s*not|never)\\s+${CONTACT_VERB}`, "giu"),
  re(`(?:you|driver|courier|rider|guys?|boy|agent|people|delivery)\\s+never\\s+${CONTACT_VERB}`, "giu"),
  // "Your drivers do not message me"; not "tell your drivers do not message me".
  re(`(?<!(?:tell|told|ask|asked|inform)\\s+)(?:your|the|these|those|his|their)\\s+(?:delivery\\s+)?(?:drivers|couriers|riders|guys|boys|agents|people|men|team|staff|company)\\s+(?:don'?t|do\\s*not|never)\\s+${CONTACT_VERB}`, "giu"),
  // "You don't message me when you come"; "you don't message me again" is a wish.
  re(`(?<!(?:tell|told|telling|ask|asked|said|say)\\s+)you\\s+(?:don'?t|do\\s*not)\\s+${CONTACT_VERB}(?=\\s+(?:when|if|about|on\\s+time|with|properly|before\\s+(?:you|coming|delivering|arriving))${R})`, "giu"),
  // "Please don't stop messaging me", "I don't want to opt out"; not "if you don't stop messaging me ..."
  re(`(?<!(?:why|if\\s+(?:you|they)|unless\\s+(?:you|they))\\s+)(?:don'?t|do\\s*not|didn'?t|did\\s*not|doesn'?t|does\\s*not|won'?t|never)(?:\\s+(?:want|wanted|need|needed|ask|asked|tell|told|said|say|have|mean|meant|wish|ever|even|you|to|them|him|please|should))*\\s+${LEAVING}`, "giu"),
  // "I am not asking you to stop messages", "nobody asked you to stop", "no need to stop messages", "you should not stop"
  re(`(?:not|no\\s+need|no\\s+one|nobody|shouldn'?t|mustn'?t)(?:\\s+(?:asking|telling|saying|requesting|asked|told|said|want|wants|wanted|ever|you|u|us|them|to|for|that|should|i))*\\s+${LEAVING}`, "giu"),
  re("(?:unsubscribe|opt[\\s-]?out)(?:\\s+(?:mujhe|abhi))?\\s+(?:(?:mat|na|nahi+n?|nhi)|(?:kar(?:na|o)?\\s+)(?:mat|nahi+n?|nhi)|(?:मत|नहीं|नही))(?:\\s+(?:karo|karna|kijiye|karein|kar|hai|hain|chahiye|chahta|chahti|करो|करना|है))*", "giu"),
  // A wish about the language is no wish for silence.
  re(`(?:don'?t|do\\s*not|stop)\\s+(?:message|messaging|text|texting|msg|contact|contacting)(?:\\s+(?:me|us))?\\s+in\\s+(?:english|hindi|tamil|hinglish)`, "giu"),
  re(`(?:how|where)\\s+(?:to|do\\s+i|can\\s+i|should\\s+i|does\\s+one)\\s+${LEAVING}|(?:do|should|must)\\s+i\\s+(?:(?:have|need)\\s+to\\s+)?${LEAVING}`, "giu"),
  // "Why did you stop messaging me?", "if you stop messaging me"
  re(`(?:(?:why|when|how\\s+come)\\s+(?:(?:did|do|does|have|has|you|they|he|she|the|driver|courier|guys?)\\s+){1,4}|(?:did|have|has|had)\\s+(?:you|they|he|she|i|we|(?:the|your)\\s+\\S+)\\s+|if\\s+(?:you|they|i)\\s+)${LEAVING}`, "giu"),
];

/** An end in words the patterns do not know ("diwali tak message mat karo"): still an end, never "for good". */
const OPEN_END = new RegExp(`${L}((?:[^\\s.,;!?।]+\\s+){1,3}(?:tak|तक|வரை))(?:${HI_TIME.fill}|${DEV_TIME.fill}|${TA_TIME.fill})\\s*$`, "iu");

interface Refusal {
  channel: "call" | "message";
  /** null: no end was given. */
  bound: string | null;
  permanent: boolean;
  /** "Don't disturb me" with no time is no opt-out. */
  weak: boolean;
  /** Only these channels are refused. */
  only?: Channel[];
  /** Too many messages, not messages as such. */
  often?: true;
  start: number;
  end: number;
}

const SEPARATE = /[;!?।\n,]|\.(?=\s|$)|(?<=\s)(?:and(?!\s+(?:again|over|night|a\s+half)(?:\s|$))|but|so(?!\s+(?:much|many|often|frequently))|because|aur|lekin|magar|और|लेकिन|मगर|ஆனால்)(?=\s)|\s[–—-]\s/giu;
const OFTEN = new RegExp(
  `${L}(?:(?:so|too|this|that)\\s+(?:much|many|often|frequently)|every\\s+(?:day|hour|minute|time|now)|(?:again|over)\\s+and\\s+(?:again|over)|repeatedly|constantly|continuously|frequently|daily|all\\s+the\\s+time|(?:unless|only\\s+if|only\\s+when)\\s+(?:it'?s\\s+|it\\s+is\\s+)?(?:really\\s+|very\\s+)?(?:urgent|important|necessary|needed|required)|more\\s+than\\s+(?:once|twice)|itn[aei]|(?:bahut\\s+)?[zj]yada|roz(?:\\s+roz)?|ba+r[\\s-]+ba+r|इतन[ेाी]|ज़्यादा|ज्यादा|रोज़?|रोज़|बार[\\s-]+बार|இவ்வளவு|அடிக்கடி|தினமும்)${R}`,
  "iu",
);
const CHANNELS: Array<[Channel, RegExp]> = [
  ["whatsapp", /whats\s?app|व्हाट्स\s?[एऐ]प|வாட்ஸ்\s?[அஆ]ப்/iu],
  ["sms", /(?:by|on|over|via|through)\s+(?:sms|[^.,;!?]*\bsms\b)|\bsms\s+(?:pe|par|se)\b/iu],
  ["email", /e-?mail/iu],
];

// A time in words no pattern above expects ("today don't message me", "message mat karo aaj ke liye"). Every word is
// sorted by itself, whatever the order: a word that names a time, a word that may stand beside one, or anything else.
const TIME_WORD = new RegExp(
  `^(?:today|tonight|tomorrow|tmrw|tmr|morning|afternoon|evening|night|noon|midnight|${WEEKDAY_EN}s?|january|february|april|june|july|august|september|october|november|december|seconds?|minutes?|mins?|hours?|hrs?|days?|weeks?|weekends?|weekdays?|months?|years?|until|till|til|b4|while|during|later|awhile|lunch|dinner|breakfast|meetings?|sleeping|driving|currently|moment|o'?clock|[ap]m|\\d{1,2}(?:[:.]\\d{2})?[ap]m|\\d+(?:hrs?|mins?|h)` +
    `|aaj|kal|parso|subah|savere|dopahar|sh?a+m|raat|din|haft[ae]|mahin[ae]|ghant[ae]|baje|bje|tak|der|abhi|fil?haa?l|${WD_HI}|diwali|holi|eid` +
    "|आज|कल|परसों|सुबह|दोपहर|शाम|रात|दिन|हफ़्ते|हफ्ते|हफ़्ता|हफ्ता|महीने|महीना|घंटे|घंटा|घण्टे|मिनट|बजे|तक|देर|अभी|फिलहाल|(?:रवि|सोम|मंगल|बुध|गुरु|बृहस्पति|शुक्र|शनि)वार|इतवार" +
    "|(?:இன்று|இன்னைக்கு|இன்றைக்கு|நாளை|காலை|மதிய|மாலை|இரவ|மணி|நேர|நிமிட|நாள்|நாட்|வார|மாத|இப்போ|இப்ப|வரை)[\\p{L}\\p{M}]*)$",
  "iu",
);
const BESIDE_TIME = new RegExp(
  `^(?:\\d{1,3}(?:[:.]\\d{1,2})?(?:st|nd|rd|th)?|in|at|on|for|from|to|by|before|after|between|through|over|the|a|an|this|that|next|coming|whole|entire|full|all|rest|of|only|just|not|about|around|office|work|time|half|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|few|some|couple|several|new|year|i|i'm|am|is|it|busy|now|right|${MONTH}` +
    "|ke|ki|ka|liye|me|mein|main|ko|se|is|iss|agle|poore|pure|pura|ek|do|teen|cha+r|pa+nch|kuch|thodi|thoda|sirf|bas|baad|pehle|" +
    "के|की|का|लिए|में|को|से|इस|अगले|पूरे|पूरा|एक|दो|तीन|चार|पाँच|पांच|कुछ|थोड़ी|थोड़ी|थोड़ा|थोड़ा|सिर्फ|बाद|पहले|ஒரு|இரண்டு|மூன்று|இந்த|அடுத்த|கொஞ்ச|கொஞ்சம்|மட்டும்|முழுவதும்|பிறகு|முன்)$",
  "iu",
);
const POLITE_WORD = /^(?:please|pls|plz|kindly|ok|okay|sir|madam|bhaiya|ji|me|mujhe|you|aap|again|मुझे|कृपया|जी|आप|எனக்கு|தயவுசெய்து)$/iu;
/** Times that say nothing about how long: past events, and beginnings of a silence with no end. */
const NO_END = new RegExp(
  `${L}(?:(?:\\S+\\s+)?(?:seconds?|minutes?|mins?|hours?|days?|weeks?|months?|years?)\\s+(?:ago|back)|yesterday|last\\s+(?:night|week|month|year|time)|any\\s?time|every\\s?time|all\\s+time|(?:rest|remainder)\\s+of\\s+(?:my|the)\\s+life|(?:day\\s+and\\s+night|din[\\s-]+raat|दिन[\\s-]+रात)|one\\s+day|these\\s+days|kal\\s+bhi|कल\\s+भी)${R}`,
  "giu",
);
const FOREVER_ANY = new RegExp(`${L}(?:${FOREVER_EN}|${HI_TIME.forever}|${DEV_TIME.forever}|${TA_TIME.forever})${R}`, "iu");
const tokens = (s: string) => s.toLowerCase().match(/[\p{L}\p{M}\p{N}']+(?:[.:]\d+)?/gu) ?? [];
/** "office time", "lunch time" */
const HOURS_OF = /\b(?:office|work|working|duty|lunch|school|college|class|meeting)\s+(?:time|hours)\b/giu;
/** "all": nothing but a time; "some": a time among other words. */
function timeIn(s: string): "all" | "some" | "none" {
  const w = tokens(s.replace(NO_END, " ").replace(/\s+and\s+a\s+half(?!\p{L})/giu, " half").replace(HOURS_OF, " hours ").replace(/\bsome\s+time\b/giu, " awhile ")).filter((x) => !POLITE_WORD.test(x));
  if (!w.some((x) => TIME_WORD.test(x))) return "none";
  return w.every((x) => TIME_WORD.test(x) || BESIDE_TIME.test(x)) ? "all" : "some";
}

/** The words around a refusal that belong to it, up to the nearest separation. */
function surroundings(t: string, start: number, end: number): { before: number; after: number; next: string } {
  const cuts = [...t.matchAll(SEPARATE)];
  const left = cuts.filter((c) => c.index + c[0].length <= start).at(-1);
  const right = cuts.findIndex((c) => c.index >= end);
  const [r, r2] = [cuts[right], cuts[right + 1]];
  return { before: left ? left.index + left[0].length : 0, after: r && right >= 0 ? r.index : t.length, next: r && right >= 0 ? t.slice(r.index + r[0].length, r2?.index ?? t.length) : "" };
}

/** What the words around it say about a refusal with no end: a time, a channel, or only "too much". */
function qualified(t: string, f: Refusal, final: boolean, stopNow: boolean): Refusal {
  const a = surroundings(t, f.start, f.end);
  const [before, after, all] = [t.slice(a.before, f.start), t.slice(f.end, a.after), t.slice(a.before, a.after)];
  if (f.channel === "message") {
    const only = CHANNELS.filter(([, p]) => p.test(all)).map(([c]) => c);
    // "by phone or message", "on this chat": not one channel only.
    if (only.length > 0 && !/(?:by|on|over|via|through)\s+(?:[^.,;]*\s)?(?:messages?|texts?|chat)(?![\p{L}\p{N}])/iu.test(all)) return { ...f, only };
    if (OFTEN.test(all)) return { ...f, often: true, permanent: false, end: f.end };
  }
  if (!f.permanent || final || FOREVER_ANY.test(all)) return f;
  const [b, c] = [timeIn(before), timeIn(after)];
  const now = !stopNow && /(?:^|\s)now\s*$/iu.test(before);
  if (b === "none" && c === "none" && !now) {
    // "Don't message me, not until 6 pm"
    return /^\s*(?:not\s+)?(?:until|till|til|before)\s/i.test(a.next) && timeIn(a.next) === "all" ? { ...f, permanent: false, bound: a.next.trim(), end: t.indexOf(a.next, f.end) + a.next.length } : f;
  }
  const clean = (s: string, k: string) => k === "all" || !tokens(s).some((x) => !POLITE_WORD.test(x));
  if (now && b === "none") return clean(before.replace(/(?:right\s+)?now\s*$/i, ""), "none") ? { ...f, permanent: false, bound: "now", start: a.before } : { ...f, permanent: false, bound: "" };
  if (clean(before, b) && clean(after, c)) return { ...f, permanent: false, bound: `${before} ${after}`.trim(), start: b === "all" ? a.before : f.start, end: c === "all" ? a.after : f.end };
  return { ...f, permanent: false, bound: "" };
}

const nfc = (s: string) => s.normalize("NFC");
/** Same length as the NFC text, so positions carry over. */
function working(text: string): string {
  let t = text.replace(/[’‘]/g, "'").replace(/[०-९]/g, (d) => String(d.charCodeAt(0) - 0x966));
  for (const p of NOT_A_WISH) t = t.replace(p, (m) => "\u0001".repeat(m.length));
  return t;
}

const UNTIL_WORD = /^(?:until|till|til|before|unless)/i;
/** "no calls please", "no more messages", "no messages before 5 pm" ask for silence; "no calls came" reports it. */
function asksForNone(before: string, said: string, after: string, hasEnd: boolean, forever: boolean): boolean {
  if (/^no\s+more/i.test(said) || hasEnd || forever) return true;
  // "no messages please today"
  if (/\s(?:please|pls|plz)(?!\p{L})/iu.test(said) && timeIn(said) !== "none") return true;
  if (/(?:please|pls|plz|kindly)[\s,]+$/i.test(before)) return true;
  const polite = /^\s*(?:please|pls|plz)?\s*(.*)$/isu.exec(after)![1]!;
  if (/(?:please|pls|plz)$/i.test(said.trim()) || /^\s*(?:please|pls|plz)(?!\p{L})/iu.test(after)) return timeIn(polite.split(/[;!?\n]|\.(?=\s|$)/u)[0]!) === "all" || /^\s*(?:$|[.,;!?\n])/.test(polite);
  return /(?:please|pls|plz)$/i.test(said) ? /^\s*(?:$|[.,;!?\n])/.test(after) : /^[\s,]*(?:please|pls|plz)\s*(?:$|[.,;!?\n])/i.test(after);
}

const ADDRESSED = /^(?:(?:please|pls|plz|kindly|just|now|ok|okay|and|so|but|hello|hi|no|yes|enough|sorry|sir|madam|you|u|people|guys|all|will|can|could|would|i\s+said|stop)(?:\s+|$))*$/iu;
/** Not a report or a denial ("he left me alone", "I told him to leave me alone", "don't remove my number"). */
function saidToUs(t: string, start: number, end: number): boolean {
  const a = surroundings(t, start, end);
  const before = t.slice(a.before, start).trim();
  // "Remove my number and add 98..." changes the number.
  if (/^\s*(?:remove|delete|erase)/i.test(t.slice(start, end)) && /(?:^|\s)(?:add|use|put|update|change|replace)\s/i.test(t.slice(end))) return false;
  return ADDRESSED.test(before) || timeIn(before) === "all" || (/^(?:until|till|til|while|when|before|during)\s/i.test(before) && timeIn(before) !== "none");
}

function refusals(t: string): Refusal[] {
  const found: Refusal[] = [];
  for (const p of PATTERNS) {
    for (const m of t.matchAll(p)) {
      const g = m.groups ?? {};
      const what = g.what ?? g.what2 ?? "";
      let channel: Refusal["channel"] = g.calls || (what && !MSG_WORD.test(what)) ? "call" : "message";
      if (g.by) {
        if (WRITTEN.test(g.by) || (/sms|mail/i.test(g.by) && !NARROWS.test(what)) || (/sms|mail/i.test(g.by) && !/phone|calls?|mobile/i.test(g.by))) channel = "message";
        else if (NARROWS.test(what) && !/whatsapp|chat/i.test(g.by)) channel = "call";
      }
      const bound = g.b2 ?? g.b3 ?? (g.mid && timeIn(g.mid) !== "none" ? g.mid.trim() : null) ?? g.b1 ?? null;
      const permanent = !!g.forever || !!g.ever || bound === null;
      const end = m.index + m[0].length;
      const open = permanent && !g.forever && LOCAL.includes(p) ? OPEN_END.exec(t.slice(0, m.index)) : null;
      if (open) {
        found.push({ channel, bound: open[1]!, permanent: false, weak: false, start: open.index, end });
        continue;
      }
      // "No calls, no messages": that nothing came is no wish that nothing should (owner decision).
      if (p === NO_NOUN && !asksForNone(t.slice(0, m.index), m[0], t.slice(end), !permanent && UNTIL_WORD.test(bound ?? ""), !!g.forever || !!g.ever)) continue;
      if (p === DONT_WANT && channel === "message" && permanent && !/messages|msgs|texts|sms|reminders|any|more|^(?:you|anyone|them|to)\s/i.test(what)) continue;
      if (THE_PRODUCT.test(m[0])) continue;
      // "No message." alone is an answer, not a request to stop.
      if (p === NO_NOUN && channel === "message" && permanent && !/^no\s+more|messages|msgs|texts|sms/i.test(m[0])) continue;
      const weak = p !== STOP_DOING && /^(?:to\s+be\s+)?disturb/i.test(what);
      if (p === ALONE && !saidToUs(t, m.index, end)) continue;
      const f = qualified(t, { channel, bound: permanent ? null : bound, permanent, weak, start: m.index, end }, !!g.forever || !!g.ever, p === STOP_DOING || p === ALONE);
      found.push(f.permanent ? f : { ...f, weak: false });
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Refusal[] = [];
  for (const f of found) if (f.start >= (out.at(-1)?.end ?? 0)) out.push(f);
  return out;
}

const isPreference = (r: Refusal) => r.channel === "call" || !r.permanent || r.only !== undefined;

// ================================================================ when a bound ends

const at = (date: string, minutes: number) => Date.parse(`${date}T00:00:00+05:30`) + minutes * 60_000;
const COUNT: Record<string, number> = { half: 0.5, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20, thirty: 30, several: 7, few: 3, some: 3, couple: 2, do: 2, teen: 3, kuch: 3, "दो": 2, "तीन": 3, "कुछ": 3, "இரண்டு": 2, "மூன்று": 3 };
const SPAN = new RegExp(`${L}(\\d{1,3}(?:\\.\\d)?|half|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|several|few|some|couple|ek|do|teen|kuch|एक|दो|तीन|कुछ|ஒரு|இரண்டு|மூன்று)(?:\\s+(?:an?|of))?\\s*(min|hour|hr|day|week|month|year|time|ghant|din|haft|mahin|मिनट|घंट|घण्ट|दिन|हफ|महीन|நிமிட|மணி\\s*நேர|நாள்|நாட்|வார|மாத)`, "iu");
const MINUTE = 60_000;
const UNIT_MS: Array<[RegExp, number]> = [
  [/^(min|मिनट|நிமிட)/i, MINUTE],
  [/^(hour|hr|time|ghant|घंट|घण्ट|மணி)/i, 60 * MINUTE],
  [/^(day|din|दिन|நாள்|நாட்)/i, 1_440 * MINUTE],
  [/^(week|haft|हफ|வார)/i, 7 * 1_440 * MINUTE],
  [/^year/i, 365 * 1_440 * MINUTE],
  [/^(month|mahin|महीन|மாத)/i, 30 * 1_440 * MINUTE],
];
const WEEKDAYS = [
  "sunday|ravi[vw]a+r|it[vw]a+r|रविवार|इतवार|ஞாயிறு",
  "monday|som[vw]a+r|सोमवार|திங்கள்",
  "tuesday|mangal[vw]a+r|मंगलवार|செவ்வாய்",
  "wednesday|budh[vw]a+r|बुधवार|புதன்",
  "thursday|(?:guru|brihaspati|veer)[vw]a+r|गुरुवार|बृहस्पतिवार|வியாழன்",
  "friday|shukra[vw]a+r|शुक्रवार|வெள்ளி",
  "saturday|shani[vw]a+r|शनिवार|சனி",
].map((s) => new RegExp(`(?:${s})`, "iu"));
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const DATE_PARTS = new RegExp(`(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH})|(${MONTH})\\s+(\\d{1,2})(?:st|nd|rd|th)?|(\\d{1,2})(?:st|nd|rd|th))`, "iu");

/** The next such calendar date from today, or null for one that does not exist. */
function nextDate(day: number, month: number | null, today: string): string | null {
  let [y, m] = [Number(today.slice(0, 4)), month ?? Number(today.slice(5, 7))];
  for (let i = 0; i < 13; i++) {
    const d = `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    if (d >= today && new Date(`${d}T00:00:00Z`).toISOString().slice(0, 10) === d) return d;
    if (month !== null) y++;
    else if (++m > 12) [y, m] = [y + 1, 1];
  }
  return null;
}

/** 1 to 12 in words, where a number is meant: before "baje", "din", "pm", or at the end of "until five". */
const NUMBER_WORD = ["one|ek|एक|ஒரு|ஒன்று", "two|do|दो|இரண்டு|ரெண்டு", "three|teen|तीन|மூன்று|மூணு", "four|cha+r|चार|நான்கு|நாலு", "five|pa+nch|पाँच|पांच|ஐந்து|அஞ்சு", "six|chh?[ea]h?|छह|छः|छे|ஆறு", "seven|sa+t|सात|ஏழு", "eight|a+th|आठ|எட்டு", "nine|nau|नौ|ஒன்பது", "ten|das|दस|பத்து", "eleven|gya+rah|ग्यारह|பதினொன்று", "twelve|ba+rah|बारह|பன்னிரண்டு"].map((s) => new RegExp(`^(?:${s})$`, "iu"));
const NUMBER_WORDS = new RegExp(`${L}(?:${NUMBER_WORD.map((p) => p.source.slice(1, -1)).join("|")})(?=\\s*(?:$|baje|bje|बजे|மணி|[ap]\\.?\\s?m${R}|o'?clock|(?:ghant|din|haft|mahin|घंट|घण्ट|दिन|हफ|महीन|நாள்|நாட்|வார|மாத)))`, "giu");

/** The first day of a month, 9 am: `ahead` months from this one. */
const monthStart = (today: string, ahead: number) => at(new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 + ahead, 1)).toISOString().slice(0, 10), 9 * 60);

/**
 * The IST instant a bound ends; null when its words give none. [ASSUMPTION] A day without a time ends
 * at 9 am; an hour without am / pm is the next one; "now", "today", "at night" last until 9 am tomorrow.
 */
export function resolveBound(raw: string, now: number): number | null {
  let b = raw.toLowerCase().replace(NUMBER_WORDS, (w) => String(NUMBER_WORD.findIndex((p) => p.test(w)) + 1));
  b = b
    .replace(/(?<![\p{L}])b4(?![\p{L}\p{N}])/gu, "before ")
    .replace(/new\s+year(?:'?s)?(?:\s+(?:day|eve))?/g, "january 1")
    .replace(/(\S+)\s+and\s+a\s+half\s+(?=\p{L})/gu, (_m, n: string) => `${(Number(n) || COUNT[n] || 1) + 0.5} `)
    .replace(/(?:an?|one|1)\s+(hour|day|week|month)\s+and\s+a\s+half/g, "1.5 $1");
  // Only the end counts: "from 2 to 4 pm", "between 2 and 4", "from tomorrow till Monday".
  const range = /(?:from|between)\s+(.+?)\s*(?:\s(?:to|till|til|until|and)\s|-)\s*(.+)$/.exec(b);
  if (range) return resolveBound(`until ${range[2]}`, now);
  const has = (s: string) => re(s).test(b);
  const today = istDate(now);
  const nineTomorrow = at(addDays(today, 1), 9 * 60);

  const span = SPAN.exec(b);
  if (span) {
    const n = /^\d/.test(span[1]!) ? Number(span[1]) : (COUNT[span[1]!] ?? 1);
    return now + n * (UNIT_MS.find(([p]) => p.test(span[2]!))?.[1] ?? 60 * MINUTE);
  }
  const weekday = WEEKDAYS.findIndex((p) => p.test(b));
  const daysTo = (d: number) => (d - istWeekday(today) + 7) % 7;
  if (!has("until|till|til|before|unless|tak|pehle|तक|पहले|வரை|முன்(?:பு|னர்|னாடி)?")) {
    // Recurring or open: no end we can compute.
    if (/^(?:when|whenever|as\s+long|so\s+long)/.test(b)) return null;
    if (has("(?:this|whole|entire)\\s+month")) return monthStart(today, 1);
    if (has("next\\s+month")) return monthStart(today, 2);
    if (has("next\\s+week")) return at(addDays(today, (daysTo(1) || 7) + 7), 9 * 60);
    if (has("(?:this|whole|entire|rest\\s+of\\s+the|is|iss|poore)\\s+(?:week|hafte)|इस\\s+(?:हफ़्ते|हफ्ते)|இந்த\\s+வாரம்")) return at(addDays(today, daysTo(1) || 7), 9 * 60);
    if (has("weekdays?")) return at(addDays(today, daysTo(6)), 9 * 60);
    // A named day is quiet to its end.
    if (has("weekends?")) return at(addDays(today, daysTo(1) || 7), 9 * 60);
    if (weekday >= 0) return at(addDays(today, daysTo(weekday) + 1), 9 * 60);
    if (has("parso|परसों")) return at(addDays(today, 3), 9 * 60);
    if (has("tomorrow|kal|कल|நாளை")) return at(addDays(today, 2), 9 * 60);
    // "At work", "in office hours", "over Diwali": temporary, but we cannot tell until when.
    const known = has(`now|today|tonight|night|moment|immediately|currently|all\\s+day|(?:whole|full|entire|rest\\s+of\\s+the)\\s+day|${PART_EN}|aaj|abhi|fil?haa?l|${PART_HI}|din|आज|अभी|फिलहाल|दिन|${PART_DEV}`) || /இன்று|இன்னைக்கு|இன்றைக்கு|இப்ப|காலை|மதிய|மாலை|இரவ/u.test(b);
    return known || /\d{1,2}(?:[:.]\d{2})?\s*(?:[ap]\.?m|baje|बजे|மணி)/u.test(b) || /^(?:after|between)\s+\d/.test(b) ? nineTomorrow : null;
  }

  let day: string | null = null;
  const dated = DATE_PARTS.exec(b);
  if (dated) {
    const month = dated[2] ?? dated[3];
    day = nextDate(Number(dated[1] ?? dated[4] ?? dated[5]), month ? MONTHS.indexOf(month.slice(0, 3)) + 1 : null, today);
    b = b.replace(dated[0], " ");
  }
  if (!day && has("day\\s+after\\s+tomorrow|parso|परसों")) day = addDays(today, 2);
  else if (!day && has("tomorrow|kal|कल|நாளை")) day = addDays(today, 1);
  if (!day && has("next\\s+week")) day = addDays(today, daysTo(1) || 7);
  if (day === null && has("next\\s+month")) return monthStart(today, 1);
  const month = day === null && !/\d/.test(b) ? re(MONTH).exec(b) : null;
  if (month) return monthStart(today, (MONTHS.indexOf(month[0].slice(0, 3).toLowerCase()) + 1 - Number(today.slice(5, 7)) + 12) % 12 || 12);
  if (!day && weekday >= 0) day = addDays(today, daysTo(weekday) || 7);

  const morning = has("morning|subah|savere|सुबह|காலை");
  const afternoon = has("afternoon|dopahar|दोपहर|மதியம்");
  const evening = has("evening|sh?a+m|शाम|மாலை");
  const night = has("night|tonight|raat|रात|இரவு");

  const clock = /(\d{1,2})(?:[:.](\d{2}))?\s*(?:([ap])\.?\s?m)?/.exec(b);
  let minutes: number | null = null;
  if (clock && Number(clock[1]) <= 23 && Number(clock[2] ?? 0) < 60) {
    let h = Number(clock[1]);
    const m = Number(clock[2] ?? 0);
    // "raat 12 / 2 baje" is after midnight.
    if (night && !clock[3] && (h === 12 || h <= 4)) h = (h % 12) + (day ? 24 : 0);
    else {
      const half = clock[3] ?? (morning ? "a" : afternoon || evening || night ? "p" : null);
      if (half && h <= 12) h = (h % 12) + (half === "p" ? 12 : 0);
      else if (h <= 12) {
        // No am / pm: the first such time still ahead (on a later day, 8 to 11 is the morning).
        const [am, pm] = [h % 12, (h % 12) + 12];
        h = day ? (h >= 8 && h < 12 ? am : pm) : at(today, am * 60 + m) > now || at(today, pm * 60 + m) <= now ? am : pm;
      }
    }
    minutes = h * 60 + m;
  } else if (has("breakfast")) minutes = 9 * 60;
  else if (has("lunch")) minutes = 13 * 60;
  else if (has("dinner")) minutes = 20 * 60;
  else if (has("noon")) minutes = 12 * 60;
  else if (has("midnight")) minutes = 24 * 60;
  else if (night) minutes = 21 * 60;
  else if (evening) minutes = 16 * 60;
  else if (afternoon) minutes = 12 * 60;
  else if (morning) minutes = 9 * 60;

  if (day === null && minutes === null) return has("today|aaj|आज|இன்று") ? nineTomorrow : null;
  const end = at(day ?? today, minutes ?? 9 * 60);
  return end > now ? end : at(addDays(day ?? today, 1), minutes ?? 9 * 60);
}

// ================================================================ readings

/** What may be left without meaning anything: "please", "just message me here", an emphatic "stop". */
const FILLER = new RegExp(
  `${L}(?:please|pls|plz|ok|okay|and|but|so|just|only|instead|thanks|thank\\s+you|sir|madam|bhaiya|ji|message|msg|text|chat|whatsapp|me|us|here|on|hi|hello|again|stop|aap|आप|aur|lekin|par|bas|mujhe|यहाँ|और|लेकिन|पर|जी|कृपया|मुझे|தயவுசெய்து|ஆனால்|எனக்கு|என்னை)${R}`,
  "giu",
);
/** Punctuation and conjunctions left dangling where a wish was cut out ("yes, and"). */
const JOIN = `${L}(?:and|but|so|aur|lekin|और|लेकिन|ஆனால்)${R}`;
const EDGES = new RegExp(`^(?:[\\s.,;!?।–—-]|${JOIN})+|(?:[\\s,;–—-]|${JOIN})+$`, "giu");

function cut(text: string, spans: Refusal[], gap: string): string {
  let out = "";
  let from = 0;
  for (const s of spans) {
    out += text.slice(from, s.start) + gap;
    from = s.end;
  }
  return out + text.slice(from);
}

/**
 * The preferences in a message, or null when it holds none. `addressField`: the message answers an
 * address question, so a wish counts only as a clause of its own and the address stays whole.
 */
export function readContactPreferences(input: string, now: number, o: { addressField?: boolean; asked?: AskedWish | null } = {}): PreferenceReading | null {
  const text = nfc(input);
  const answer = o.asked ? answered(text, o.asked, now, o.addressField ?? false) : null;
  if (answer) return { preferences: [answer], rest: null };
  const allowedFrom = restrictedPermission(working(text));
  if (allowedFrom !== null) return { preferences: [{ kind: "hold", until: resolveBound(`until ${allowedFrom}`, now) }], rest: null };
  const own = (r: Refusal) => /(?:^|[.,;!?।\n])\s*(?:(?:and|but|please)\s+)*$/iu.test(text.slice(0, r.start)) && /^\s*(?:$|[.,;!?।\n])/u.test(text.slice(r.end));
  const wishes = refusals(working(text)).filter((r) => isPreference(r) && (!o.addressField || own(r)));
  if (wishes.length === 0) return null;
  const preferences: ContactPreference[] = [];
  const put = (p: ContactPreference) => {
    const same = preferences.findIndex((q) => q.kind === p.kind && (q.kind !== "no_channel" || q.code === (p as typeof q).code));
    if (same < 0) preferences.push(p);
    else preferences[same] = p;
  };
  for (const w of wishes) {
    if (w.often) {
      put({ kind: "frequency", code: "unclear", until: null });
      continue;
    }
    const until = w.bound === null ? null : resolveBound(w.bound, now);
    // "Don't call me after 9 pm" has no end we can store: no calls at all, the stricter reading.
    const p: ContactPreference = w.channel === "call" ? { kind: "no_call", until: w.bound !== null && /^(?:after|between)\b|ke\s+baad|के\s+बाद|மேல்|பிறகு/iu.test(w.bound) ? null : until } : { kind: "hold", until };
    if (w.only) for (const code of w.only) put({ kind: "no_channel", code, until });
    else put(p);
  }
  const left = cut(text, wishes, " ");
  const rest = /[\p{L}\p{N}]/u.test(left.replace(FILLER, " ")) ? left.replace(EDGES, "").replace(/\s+/g, " ").trim() : null;
  return { preferences, rest };
}

/** The answer to "until when?" or "how often?". */
function answered(text: string, asked: AskedWish, now: number, addressField: boolean): ContactPreference | null {
  const t = text.trim().toLowerCase();
  if (asked === "frequency") {
    const code: Frequency | null = /(?:once|one\s+time|1\s+time|twice|one\s+message|1\s+message)?\s*(?:a|per|every|each|in\s+a)?\s*(?:day|daily)|din\s+m[ei]n?\s+(?:ek|1)|दिन\s+में\s+(?:एक|1)|ஒரு\s+நாளைக்கு/u.test(t) && t.length < 60 ? "daily" : /week|hafte|हफ्ते|வார/u.test(t) && t.length < 60 ? "weekly" : /(?:urgent|important|necessary|needed|zaroori|zaruri|ज़रूरी|जरूरी|அவசிய|முக்கிய)/u.test(t) && t.length < 60 ? "important_only" : null;
    // "Come any day", "deliver next week" speak of the delivery.
    return code && !/deliver|come|send\s+(?:it|the)|parcel|order|aana|aao/u.test(t) ? { kind: "frequency", code, until: null } : null;
  }
  const w = tokens(t).filter((x) => !POLITE_WORD.test(x));
  if (w.length === 0 || !w.every((x) => TIME_WORD.test(x) || BESIDE_TIME.test(x)) || !w.some((x) => TIME_WORD.test(x) || (!addressField && /\d/.test(x)))) return null;
  // A length ("2 hours") or its own "until / tak" reads as it stands; "5 pm" and "tomorrow" are the end.
  const own = SPAN.test(t) || /(?:until|till|til|before|tak|तक|வரை)/u.test(t);
  const until = resolveBound(own ? t : `until ${t}`, now);
  return until === null ? null : { kind: "hold", until };
}

/** The customer refuses messages altogether, with no end: an opt-out. */
export function refusesMessages(input: string): boolean {
  return refusals(working(nfc(input))).some((r) => r.channel === "message" && r.permanent && !r.weak && !r.only);
}

/** "How do I unsubscribe?", "do I have to opt out?" */
export const asksHowToLeave = (input: string): boolean => re(`(?:how|where|do\\s+i|should\\s+i|can\\s+i|kaise|कैसे|எப்படி)${R}[^.;!\\n]{0,40}?${LEAVING}|${LEAVING}\\s+(?:kaise|कैसे|எப்படி)`, "iu").test(nfc(input));

/** The message without its preferences, conditions and complaints: what is left can still be an opt-out. */
export function withoutPreferences(input: string): string {
  const t = working(nfc(input));
  return cut(t, refusals(t).filter(isPreference), " . ");
}

// ================================================================ taking a preference back

const LIFT_VERB = "(?:call|phone|ring|message|msg|text|contact|whatsapp)";
const LIFT_WHAT = `(?<what>${LIFT_VERB}(?:\\s+(?:me|us))?(?:\\s*(?:,|/|or|and)\\s*${LIFT_VERB}(?:\\s+(?:me|us))?)*)`;
const NOW_ON = "(?:\\s+(?:now|again|any\\s*time|here|on\\s+(?:chat|whatsapp)))";
/** Nothing may follow that narrows it: "you can message me after 5" gives no permission for now. */
const NO_MORE = `(?=\\s*(?:(?:please|pls|plz|thanks)\\s*)?(?:$|[.;!?\\n]|,(?!\\s*(?:but|only|after|until|till|before|if|tomorrow|kal|not|don'?t)${R})))`;
const START = "(?:^|[.;!?\\n]\\s*|,\\s*)";
/** The same for Hindi and Tamil word order, where the restriction, the refusal or the person follows the verb. */
const LOCAL_END = `(?=\\s*(?:(?:ji|na|please|जी|ना)\\s*)?(?:$|[.!?;।\\n]))`;
/** ... and nothing but an assent may stand before it: "driver ko bolo mujhe call kar sakte ho". */
const ASSENT = /^[\s,]*(?:(?:ok|okay|haan|han|ha|ji|yes|theek|thik|hai|accha|acha|please|ठीक|है|हाँ|हां|जी|अच्छा|சரி|ஆம்)[\s,]+)*$/iu;
const LIFTS = [
  re(`(?<!(?:if|when|once|unless|until|why|before|after)\\s+)(?:you|u)\\s+(?:can|may)\\s+(?:now\\s+)?${LIFT_WHAT}${NOW_ON}*${NO_MORE}`, "giu"),
  re(`(?:feel\\s+free\\s+to|go\\s+ahead\\s+and|(?:it'?s|it\\s+is)\\s+(?:now\\s+)?(?:ok|okay|fine|alright)\\s+(?:now\\s+)?to)\\s+${LIFT_WHAT}${NOW_ON}*${NO_MORE}`, "giu"),
  new RegExp(`${START}(?:(?:ok|okay|yes|please|and|so|now)\\s+)*${LIFT_WHAT}${NOW_ON}+${NO_MORE}`, "giu"),
  new RegExp(`${START}(?:ok|okay|yes|sure|now)\\s+(?:please\\s+)?${LIFT_WHAT}${NO_MORE}`, "giu"),
  re("(?:(?:ab|phir\\s+se|dobara|wapas|aap|tum|mujhe)\\s+)+(?<what>(?:message|msg|sms|call|phone)(?:\\s+(?:ya|aur)\\s+(?:message|msg|sms|call|phone))*)\\s+(?:kar|bhej)\\s+sakt[aei]\\s+(?:ho|hain?)" + LOCAL_END, "giu"),
  re("ab\\s+(?:(?:aap|tum|mujhe|phir\\s+se)\\s+)*(?<what>(?:message|msg|sms|call|phone)(?:\\s+(?:ya|aur)\\s+(?:message|msg|sms|call|phone))*)\\s+(?:karo|kariye|kijiye|kar\\s+do|kar\\s+dijiye|bhejo|bhejiye|bhej\\s+do)" + LOCAL_END, "giu"),
  re("(?:(?:अब|फिर\\s+से|दोबारा|आप|तुम|मुझे)\\s+)+(?<what>(?:मैसेज|संदेश|कॉल|फोन)(?:\\s+(?:या|और)\\s+(?:मैसेज|संदेश|कॉल|फोन))*)\\s+(?:कर|भेज)\\s+सकत[ेाी]\\s+(?:हैं|हो|है)" + LOCAL_END, "giu"),
  re("(?:இப்போது|இனி|மீண்டும்)\\s+(?:எனக்கு\\s+)?(?<what>மெசேஜ்|செய்தி|கால்|ஃபோன்|போன்)\\s+(?:அனுப்பலாம்|பண்ணலாம்|செய்யலாம்)" + LOCAL_END, "giu"),
];
const LOCAL_LIFTS = LIFTS.slice(4);
/** A sentence of its own that takes some of it back: "You can message me. But only after 5." */
const NARROWED_NEXT = /^[\s.,;!–—-]*(?:but|only|after|until|till|before|if|when|not|lekin|magar|par|sirf|agar|लेकिन|मगर|पर|सिर्फ|अगर|ஆனால்)(?![\p{L}\p{M}])/iu;

const MSG_ONLY = "(?:message|msg|text|contact|sms|whatsapp)";
/** "You can message me, but after 5" is a hold until then, not a permission (owner decision 7). */
const FROM_THEN = [
  re(`(?:you|u)\\s+(?:can|may)\\s+(?:only\\s+)?(?:call\\s+(?:or|and)\\s+)?${MSG_ONLY}(?:\\s+(?:me|us))?[\\s,.;–—-]*(?:(?:but|only|just)\\s+)*(?:after|from)\\s+(?<from>${WHEN_EN})`, "iu"),
  re(`(?:only\\s+${MSG_ONLY}(?:\\s+(?:me|us))?|${MSG_ONLY}\\s+(?:me|us)\\s+only)\\s+(?:after|from)\\s+(?<from>${WHEN_EN})`, "iu"),
  re(`(?:message|msg|sms)\\s+(?:kar|bhej)\\s+sakt[aei]\\s+(?:ho|hain?)[\\s,.;–—-]*(?:(?:lekin|par|magar|but|sirf|bas)\\s+)*(?<from>(?:${any(DAY_HI, PART_HI, NUM_CLOCK_HI)}\\s+)+)ke\\s+baad`, "iu"),
  re(`(?:मै?े?सेज|संदेश)\\s+(?:कर|भेज)\\s+सकत[ेाी]\\s+(?:हैं|हो|है)[\\s,.;–—-]*(?:(?:लेकिन|पर|मगर|सिर्फ)\\s+)*(?<from>(?:${any(DAY_DEV, PART_DEV, NUM_CLOCK_DEV)}\\s+)+)के\\s+बाद`, "iu"),
];
function restrictedPermission(t: string): string | null {
  for (const p of FROM_THEN) {
    const m = p.exec(t);
    if (m && !NO_PERMISSION.test(t.slice(0, m.index).split(/[.;!?\n।]/u).at(-1)!)) return m.groups!.from!.trim();
  }
  return null;
}
/** A condition, denial, report or question is no permission: "if you message me again", "who said you can". */
const NO_PERMISSION = re("if|unless|who|whether|why|how|never|not|no\\s+one|nobody|don'?t|didn'?t|can'?t|cannot|won'?t|did|do|does|kya|agar|kaun|kisne|mat|क्या|अगर|किसने|मत", "iu");

/**
 * The preferences a message takes back: "You can message me now". Nothing less explicit ends one; an
 * ordinary message ("ok thanks") does not. An opt-out is never lifted here.
 */
export function liftedPreferences(input: string): Array<ContactPreference["kind"]> {
  const t = working(nfc(input));
  // A refusal beside it is a wish of its own: "don't call me, message me now".
  const blank = refusals(t).reduce((x, r) => x.slice(0, r.start) + " ".repeat(r.end - r.start) + x.slice(r.end), t);
  const allowed = (m: RegExpMatchArray, local: boolean) => {
    const end = m.index! + m[0].length;
    const before = blank.slice(0, m.index! + m[0].search(/[^\s.;!?,]/u)).split(/[.;!?\n।]/u).at(-1)!;
    if (local && !ASSENT.test(before)) return false;
    return !NARROWED_NEXT.test(blank.slice(end)) && !NO_PERMISSION.test(before) && !/^[^.;!\n।]*?(?:\?|(?<!\p{L})(?:kya|क्या)(?!\p{L}))/u.test(blank.slice(end));
  };
  const said = LIFTS.flatMap((p) => [...blank.matchAll(p)].filter((m) => allowed(m, LOCAL_LIFTS.includes(p))));
  const what = said.map((m) => m.groups?.what ?? "").join(" ");
  const onWhatsapp = said.some((m) => /whatsapp/i.test(m[0]));
  return [...(/call|phone|ring|contact|कॉल|फोन|கால்|போன்/iu.test(what) ? (["no_call"] as const) : []), ...(MSG_WORD.test(what) ? (["hold"] as const) : []), ...(onWhatsapp ? (["no_channel"] as const) : [])];
}
