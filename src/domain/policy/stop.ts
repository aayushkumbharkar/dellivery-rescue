/**
 * Opt-out detection.
 *
 * 1. Gold-set STOP command (D-2): ONLY a message that equals "STOP" after
 *    whitespace trimming and case normalization. Detected before any other intent.
 * 2. Natural-language opt-out: a separate, high-precision lexicon of explicit
 *    "stop messaging me" requests, plus STOP as a separate command: a sentence of its own, or at the
 *    end of the message in any case ("Deliver tomorrow stop"). It must not match abuse such as "stop
 *    wasting my time", an address ("near bus stop, Ring Road") or a leading, emphatic "Stop, don't
 *    call me". At the start it counts only as a request to end the contact ("stop now", "STOP wrong
 *    number"; owner decision 1). Where a name before it may be a place ("Dadar, stop"), nothing is
 *    decided: stopIsUnclear, and the customer is asked (owner decision 4). A phone-call-only or time-bound
 *    request is a contact preference, not an opt-out: contact-preference.ts.
 */
import { asksHowToLeave, refusesMessages, withoutPreferences } from "./contact-preference";

export function isStandaloneStop(text: string): boolean {
  return text.trim().toUpperCase() === "STOP";
}

const NL_OPT_OUT_PATTERNS: RegExp[] = [
  // English: explicit cessation of messages/contact
  /\b(stop|quit)\s+(sending|messaging|texting|contacting)\b/i,
  /\b(don'?t|do not|never)\s+(message|text|contact|msg)\s+me\b/i,
  /\bunsubscribe\b/i,
  /\bopt[\s-]?out\b/i,
  // Hinglish (Roman)
  /\b(bhejna|bhejo|message|msg|sms)\s+(band\s+karo|mat\s+bhejo|mat\s+karo)\b/i,
  /\b(message|msg|sms)\s+mat\s+(bhejo|karo)\b/i,
  // Hindi (Devanagari)
  /(मैसेज|मेसेज|संदेश)\s*(मत|न|ना)\s*(भेजो|भेजें|भेजिए|भेजे)/,
  /(मैसेज|संदेश)\s*भेजना\s*बंद\s*(करो|करें|कीजिए)/,
  // Tamil
  /(மெசேஜ்|செய்தி)\s*(அனுப்ப\s*வேண்டாம்|அனுப்பாதீர்கள்)/,
];

// ================================================================ STOP as a separate command (owner decision A)
//
// "Deliver tomorrow stop" is the command in any case, with or without punctuation; "Near S.T. stop" and
// "Shivaji Chowk STOP" are places. Three questions, in this order: does "stop" end a sentence, is it cut off
// from the words before it, and if not, does the word before it make it a noun or part of a verb?

const words = (s: string) => new Set(s.trim().split(/\s+/));
const W = "[\\p{L}\\p{M}\\p{N}]";
const STOP_WORD = new RegExp(`(?<!${W})stop(?!${W})`, "giu");
/** What may follow: the end, the end of a sentence, or politeness and then the end. A comma goes on ("Stop, don't call me"). */
const SENTENCE_ENDS = /^(?:\s*,?\s*(?:please|pls|plz|thanks|thank\s+you|ok|okay)(?![\p{L}\p{M}\p{N}]))*["'”’*_)\s\p{So}\uFE0F]*(?:$|[.!?;।…\n])/iu;
/** The very end of the message, whatever punctuation is left: "Stop,", "STOP -". */
const MESSAGE_ENDS = /^[^\p{L}\p{M}\p{N}]*$/u;
const NOTHING_AFTER = /^(?:[^\p{L}\p{M}\p{N}]|(?<![\p{L}\p{M}\p{N}])(?:please|pls|plz|thanks|thank|you|ok|okay|sir|madam|bhaiya|ji)(?![\p{L}\p{M}\p{N}]))*$/iu;
/** "S.T.", "Opp.": the dot belongs to the word and ends no sentence. */
const ABBREVIATION = /(?<![\p{L}\p{M}\p{N}])(\p{L}|opp|nr|rd|st|stn|bldg|apt|sec|govt|hosp|dr|mr|mrs|ms|smt)\./giu;

/** Kinds of stop, determiners and ordinals: "the last stop". */
const NOUN_BEFORE = words("bus metro tram train auto rickshaw truck tempo taxi cab railway pit full short last next first second third final previous nearest the a an my your our his her their its every each any बस मेट्रो ऑटो ट्राम பஸ் பேருந்து மெட்ரோ");
/** "did not stop", "refused to stop". */
const VERB_BEFORE = words("not never don't dont doesn't doesnt didn't didnt won't wont can't cant cannot couldn't wouldn't to will would did does can could should must may might shall non let mat मत नॉन");
const PREPOSITION = words("near nr opp opposite behind beside besides at from to till until by after before past towards outside around next close");
const PLACE = words(
  "st chowk chauk nagar road rd marg gali colony society sector bazaar bazar market temple mandir masjid mosque dargah church gurudwara school college university hospital station stn depot naka circle cross park garden tower towers mall bridge flyover layout vihar enclave village gaon stand junction signal theatre cinema bank pump lane street avenue highway lake hotel chawl wadi peth palya halli puram square corner complex terminal terminus airport " +
    "चौक नगर रोड मार्ग गली मंदिर मस्जिद बाज़ार बाजार बाज़ार स्टेशन कॉलोनी सेक्टर अस्पताल स्कूल पार्क विहार गाँव गांव சாலை நகர் தெரு கோயில் கோவில் நிலையம் ரோடு பள்ளி மருத்துவமனை",
);
const NUMBERED = words("sector phase block gate platform cross ward zone lane gali street route bus stop no number pillar flat house shop plot door floor wing building bldg room km pole unit");
/** Words of an address: an unknown word in the same clause is then a place name, not the end of a message. */
const ADDRESS_WORD = words("flat house shop plot door floor wing building bldg room no number address landmark pillar pole block sector phase gate lane area locality घर पता मकान फ्लैट दुकान வீடு முகவரி கடை");
/** Part of a building: "main gate stop" is a place, "leave it at my door stop" is not. */
const BUILDING = words("gate shop office flat door house work");
/** Words of an ordinary message: after one of these "stop" stands alone. */
const ORDINARY = words(
  "yes no ok okay okk please pls plz kindly now today tomorrow tonight yesterday later soon again already morning afternoon evening night noon am pm oclock o'clock hour hours hrs minute minutes day days week weeks month time date monday tuesday wednesday thursday friday saturday sunday january february march april june july august september october november december " +
    "i me you he she it we us they them him this that these those here there it's its i'm who what when where why how and or but so just only also really very too enough more much sorry thanks thank sir madam hello hi hey bro bhai " +
    "come comes coming came go going gone get got take taken give given send sent deliver delivered delivery cancel cancelled canceled cancellation return returned refund want wanted need needed interested busy available free wrong right correct same different old new bad good fine done finished late early call calls called calling message messages messaging msg text sms contact contacting disturb harass spam waste annoying useless help know understand told said say pay paid pick picked reschedule rescheduled change changed update wait waiting leave keep bring receive received accept refuse refused reject rejected stop quit off out in on up down " +
    "order orders parcel package product item money payment cash cod prepaid upi address phone number mobile otp driver courier agent manager person people wife husband mother father brother sister son daughter neighbour neighbor guard security reception home house office shop door gate flat work is am are was were be been have has had do doing not_needed ordered bought buy all everything nothing anymore any_more " +
    "kal aaj parso abhi ab subah shaam sham dopahar raat baje bje nahi nahin nhi haan han ha ji hai hain hu hoon ho tha thi karo karna kro kijiye kar kariye chahiye chaiye do dena dijiye lo lena aana aao aaiye aa jao jana bhejo bhejna bhej de le mujhe mera mere meri aap ghar pe par ko se tak wapas vapas galat pata ruko band " +
    "scam scammer fraud fraudulent fake cheat cheater cheating worst pathetic terrible horrible disgusting rubbish nonsense company service never mind required mistake bye goodbye enough spamming harassment irritating people idiots " +
    "कल आज परसों अभी अब सुबह शाम दोपहर रात बजे नहीं हाँ हां जी को से तक घर पर मुझे मेरा आप वापस गलत पता बंद ठीक नमस्ते धन्यवाद " +
    "நாளை இன்று இப்போது காலை மாலை மதியம் இரவு மணிக்கு மணி வேண்டாம் வேண்டும் ஆம் இல்லை சரி வாங்க வாருங்கள் வரவும் வா கொடுங்கள் அனுப்புங்கள் எனக்கு நான் வீட்டில் வீடு நன்றி போதும் தேவையில்லை தவறான எண் தொந்தரவு செய்யாதீர்கள்",
);
/** Hindi verb forms: "आइए", "भेजो", "करना", "है". */
const HINDI_VERB = /^(?:है|हैं|हूँ|हूं|हो|था|थी|दो|लो|गया|गयी|गई|.+(?:ना|ओ|ो|इए|िए|इये|िये|ाएं|ाएँ|ूंगा|ूँगा|ूंगी|ेगा|ेंगे|कर))$/u;
/** "Why did the driver stop", "when will he stop". "Will you stop" is still addressed to us. */
const QUESTION = /^(?:(?:and|so|but)\s+)?(?:(?:why|when|where|how)\s+)?(?:did|does|do|will|would|can|could|has|had|didn't|doesn't)\s+(?:he|she|it|they|(?:the|your|that|my|this)\s+\S+)$|^(?:why|when|where|how)\s+(?:did|does|do|will|would|have)\s+you$/iu;

/** "leave it outside", "the day after", "I told you before": the word ends its phrase and "stop" is no part of it. */
const ADVERB_ENDS = /(?:^|\s)(?:(?:it|them|this|that|parcel|package|order|box|item)\s+(?:outside|inside|behind)|(?:day|week|month|soon|that)\s+after|(?:told|asked|informed|warned|messaged|called)\s+(?:you|u|them)\s+(?:already\s+)?before|(?:call|message|text|tell|ask|inform|pay|refund|help|contact)\s+(?:me|us|him|her|them)\s+(?:first|next|last)|in\s+full|not\s+around)$/u;
/** "I want you to stop", "you must stop": said to us. */
const TOLD_TO = /(?:^|\s)(?:(?:want|wants|wanted|need|asked|asking|told|telling|ask|tell|request|requesting|requested|like|beg|begging)\s+(?:you|u)(?:\s+(?:all|guys|people))?\s+to|(?:you|u)\s+(?:need|have|ought|are\s+requested|better)(?:\s+to)?|(?:you|u)\s+(?:must|should|can|may|could|shall|will)|(?:you'd|you)\s+better)$/u;
/** "I moved to Pune": where someone went is news, not an address. */
const MOVED = /(?:^|\s)(?:moved|shifted|relocated|transferred|gone|went|travelling|traveling)\s+(?:to|from)\s+\S+(?:\s+\S+)?$|(?:^|\s)out\s+of\s+(?:station|town|city)$/u;
/** "I am at the airport": news, or the name of the stop. */
const SOMEONE_IS = /(?:^|\s)(?:i|we|he|she|they|son|daughter|husband|wife|mother|father|brother|sister)\s*(?:'m|am|is|are|was|'s)\s+(?:in|at)\s|^i'm\s+(?:in|at)\s/u;
/** "I didn't say stop", "I never asked for a stop". */
const NOT_SAID = /(?:^|\s)(?:not|never|don't|dont|didn't|didnt|nobody|no\s+one)\s+(?:\S+\s+){0,2}?(?:say|said|type|typed|write|wrote|written|mean|meant|send|sent|press|pressed)(?:\s+(?:to|you|the|word))*$/u;
/**
 * "Stop" at the start of a sentence, said to end the contact. Not "stop at the gate", "stop the delivery",
 * "Stop, don't call me". "Stop it" is no command either (owner decision 2026-12-27).
 */
const STOP_FIRST = new RegExp(
  `(?:^|[.!?।\\n]\\s*)(?:(?:please|pls|plz|kindly|ok|okay|just|hello|hi|sir|madam|no)[\\s,]+)*stop(?:` +
    `\\s+(?:this|now|right\\s+now|immediately|at\\s+once|already|everything|all\\s+(?:this|of\\s+(?:it|this))|karo|kro|kariye|kijiye|kar\\s+do|kardo|करो|करें|कीजिए|कर\\s+दो|பண்ணுங்க|பண்ணுங்கள்|செய்யுங்கள்)(?:\\s+(?:now|please|pls|plz|immediately|right\\s+now|sir|madam|ok))*\\s*(?:$|[.!?।\\n])` +
    `|[\\s,.:;!–—-]+(?:(?:this|it|you)\\s*(?:'s|\\s+is|\\s+have|\\s+got)\\s+)?(?:a\\s+|the\\s+)?(?:wrong\\s+(?:number|person|no)|galat\\s+(?:number|aadmi)|गलत\\s+नंबर|தவறான\\s+எண்|not\\s+my\\s+(?:order|parcel|number)|(?:i\\s*(?:'m|\\s+am)\\s+)?not\\s+interested|spam)(?![\\p{L}\\p{M}\\p{N}])(?!\\s+(?:address|house|door|gate)))`,
  "iu",
);
const NOT_TOLD = /(?:^|\s)(?:not|never|don't|dont|didn't|didnt|doesn't|where|when|if|why|how|which|whether)(?:\s|$)/u;

/**
 * Is "stop" after these words of the same clause a command of its own? `addressField`: the message answers
 * an address question, so an unknown word is a name.
 */
function standsAlone(clause: string, addressField: boolean): boolean {
  if (clause.trim().split(/\s+/).length > MAX_CLAUSE_WORDS) clause = clause.trim().split(/\s+/).slice(-MAX_CLAUSE_WORDS).join(" ");
  const all = clause.toLowerCase().replace(/[‘’]/g, "'").split(/[\s-]+/).map((w) => w.replace(/[^\p{L}\p{M}\p{N}']/gu, "")).filter(Boolean);
  const last = all.at(-1);
  if (last === undefined) return true;
  const before = all.at(-2);
  const said = all.join(" ");
  if (ADVERB_ENDS.test(said) || (TOLD_TO.test(said) && !NOT_TOLD.test(said))) return true;
  if (PLACE.has(last) && before === "in") return true; // "I am in hospital"
  if (MOVED.test(said)) return true;
  if (NOUN_BEFORE.has(last) || VERB_BEFORE.has(last) || PLACE.has(last) || PREPOSITION.has(last) || QUESTION.test(said)) return false;
  if (last === "office" && before === "post") return false;
  // "Cancel this stop" is a command; "at this stop" and "this stop" are not.
  if (/^(?:this|that|these|those)$/.test(last)) return before !== undefined && !PREPOSITION.has(before);
  // A phone, order or PIN number ends a message; a short number may be a pillar, a sector, a flat.
  if (/^\d+$/.test(last)) return last.length >= 4 || before === undefined || !(NUMBERED.has(before) || all.some((w) => PREPOSITION.has(w) && w !== "to" && w !== "at" && w !== "from" && w !== "after" && w !== "before" && w !== "by" && w !== "till" && w !== "until"));
  const ordinary = (w: string) => ORDINARY.has(w) || /^\d+(?:am|pm|st|nd|rd|th)?$/.test(w) || HINDI_VERB.test(w);
  if (BUILDING.has(last) && (addressField || all.slice(0, -1).every((w) => !ordinary(w)))) return all.length === 1 && !addressField;
  if (ordinary(last)) return true;
  if (addressField) return false;
  // An unknown word: a name if it hangs on a preposition or a place word, or if the clause is nothing but names.
  const tail = all.slice(all.findLastIndex(ordinary) + 1);
  // "Give it to Ramesh" names a person.
  if (tail.length === 2 && tail[0] === "to" && /(?:^|\s)(?:give|gave|hand|handed|pay|paid|talk|speak|spoke)\s/u.test(said)) return true;
  if (tail.some((w) => PREPOSITION.has(w) || PLACE.has(w))) return false;
  // "Flat 5 Andheri" and "my address is Andheri East" name a place.
  if (all.some((w) => ADDRESS_WORD.has(w) || /^\d+(?:st|nd|rd|th)?$/.test(w))) return false;
  const lead = all[all.length - tail.length - 1];
  if (lead !== undefined && PREPOSITION.has(lead)) return false;
  return tail.length < all.length || all.length > 3;
}

/** A name that may be a place, or news that may name one: neither a command nor surely an address. */
function maybeName(clause: string, cutOff: boolean): boolean {
  const all = clause.toLowerCase().replace(/[‘’]/g, "'").split(/[\s-]+/).map((w) => w.replace(/[^\p{L}\p{M}\p{N}']/gu, "")).filter(Boolean);
  if (SOMEONE_IS.test(all.join(" "))) return true;
  if (cutOff) return true;
  if (all.length === 0 || all.length > 3) return false;
  return !all.some((w) => NOUN_BEFORE.has(w) || VERB_BEFORE.has(w) || PLACE.has(w) || PREPOSITION.has(w) || ADDRESS_WORD.has(w) || NUMBERED.has(w) || /\d/.test(w));
}
const MAX_CLAUSE_WORDS = 60;

function hasStopCommand(raw: string, addressField = false): boolean {
  return readStop(raw, addressField) === "command";
}

function readStop(raw: string, addressField: boolean): "command" | "unclear" | null {
  const text = raw.replace(/[‘’]/g, "'").replace(ABBREVIATION, "$1");
  if (STOP_FIRST.test(text)) return "command";
  let unclear = false;
  for (const m of text.matchAll(STOP_WORD)) {
    const after = text.slice(m.index + m[0].length);
    if (!SENTENCE_ENDS.test(after) && !MESSAGE_ENDS.test(after)) continue;
    const before = text.slice(0, m.index).replace(/["'“‘*_(]+$/u, "");
    if (/(?:^|[.!?;।…\n])\s*$/u.test(before)) return "command";
    if (!NOTHING_AFTER.test(after)) continue;
    const cutOff = /(?:[,:–—]|\s-)\s*$/u.test(before);
    const clause = (cutOff ? before.replace(/[,:–—\s-]+$/u, "") : before).split(/[,;!?।…\n–—]|[.:](?=\s)|\s-\s/u).at(-1)!;
    const said = clause.toLowerCase().trim();
    if (NOT_SAID.test(said)) continue;
    if (standsAlone(clause, addressField)) return "command";
    // Cut off from "don't", "no, not": no place there. A place or a name before the comma is not decided here.
    if (cutOff && !addressField && VERB_BEFORE.has(said.split(/\s+/).at(-1)!)) return "command";
    if (!addressField && maybeName(clause, cutOff)) unclear = true;
  }
  return unclear ? "unclear" : null;
}

/**
 * The message may ask us to stop, or name a place, or ask how to stop. Nothing is stored; the customer is told
 * how to say it. Never while an address is being answered: there it is part of the address.
 */
export function stopIsUnclear(text: string, o: { addressField?: boolean } = {}): boolean {
  if (o.addressField || isOptOutMessage(text)) return false;
  return readStop(text, false) === "unclear" || asksHowToLeave(text);
}

export function detectNaturalLanguageOptOut(text: string, o: { addressField?: boolean } = {}): boolean {
  if (isStandaloneStop(text)) return false; // handled by the command path
  if (hasStopCommand(text, o.addressField) || refusesMessages(text)) return true;
  const rest = withoutPreferences(text);
  if (hasStopCommand(rest, o.addressField)) return true; // "Don't call me stop"
  return NL_OPT_OUT_PATTERNS.some((re) => re.test(rest));
}

/** The STOP command or its natural-language equivalent. */
export function isOptOutMessage(text: string, o: { addressField?: boolean } = {}): boolean {
  return isStandaloneStop(text) || detectNaturalLanguageOptOut(text, o);
}
