/**
 * Deterministic checks on the model's proposed intent (D4-9). The model still proposes the intent; these
 * rules only stop a proposal the text contradicts from starting or ending something. Pure.
 *
 * Standalone STOP and the explicit opt-out lexicon (policy/stop.ts) run BEFORE this and are unchanged:
 * nothing here can create or remove an opt-out.
 */
import { classifySanitized } from "../../ai/mock-provider";
import type { Intent } from "../../shared/contracts/domain";
import type { ConcessionReading } from "./concession";

export type IntentRule = "concession_request" | "concession_unclear" | "abuse_not_opt_out" | "rude_request" | "handoff_unconfirmed";
/** Enum labels only; used by the evaluation, never persisted or logged. `model` is null when the provider failed. */
export interface IntentTrace {
  model: Intent | null;
  final: Intent;
  rule: IntentRule | null;
}

const word = (alternatives: string) => new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])(?:${alternatives})(?![\\p{L}\\p{M}\\p{N}])`, "iu");

/** Insults from the baseline lexicon. "Don't bother me" phrases are left out: they are close to an opt-out. */
const INSULT = word("idiots?|stupid|bloody|useless|worst\\s+company|go\\s+to\\s+hell|bekaar|pagal|बेकार|पागल|பயனற்ற");
/** Any sign the customer means messages or calls: then it may be a rude but real opt-out, so it is left alone. */
const CONTACT = word(
  "messag\\p{L}*|msgs?|sms|text(?:s|ing)?|calls?|calling|contact\\p{L}*|whatsapp|notif\\p{L}*|phone|unsubscribe|मैसेज|संदेश|कॉल|फोन|மெசேஜ்|செய்தி\\p{L}*|அழை[\\p{L}\\p{M}]*|போன்",
);
/** Signs of something else to act on (leave me alone, take my number off, take the parcel back): not merely an insult. "You bother me" is only a complaint. */
const OTHER_REQUEST = word(
  "leave\\s+me|(?:remove|delete|take)\\s+(?:me|my)|number|list|spam\\p{L}*|send\\p{L}*|take\\s+it\\s+(?:back|away)|return|refuse|cancel|not\\s+mine|deliver|bring|pay|address" +
    "|(?:dobara|dubara|phir)\\s+mat|mat\\s+bhej\\p{L}*|bhej\\p{L}*|wapas|vapas|(?:दोबारा|फिर)\\s+मत|भेज[\\p{L}\\p{M}]*|वापस|नंबर|पता|அனுப்ப[\\p{L}\\p{M}]*|திருப்பி|எண்[\\p{L}\\p{M}]*|முகவரி",
);
/** Generous on purpose: a cue only confirms a handoff the model already proposed. */
const PERSON = word(
  "humans?|agents?|manager|supervisor|representative|executive|operator|officer|staff|team|support|customer\\s+(?:care|service)|persons?|people|someone|somebody|anyone|talk|speak|connect|transfer|escalate|complain\\p{L}*|call\\s*(?:me|back)|callback|phone\\s+(?:me|kar\\p{L}*)|number|helpline|boss" +
    "|insaan|aadmi|banda|kisi|baat|call\\s+kar\\p{L}*|इंसान|आदमी|मैनेजर|एजेंट|अधिकारी|कस्टमर\\s+केयर|किसी|बात|कॉल|फोन\\s+कर[\\p{L}\\p{M}]*|नंबर|शिकायत|மனித[\\p{L}\\p{M}]*|மேலாள[\\p{L}\\p{M}]*|ஏஜென்ட்|அதிகாரி[\\p{L}\\p{M}]*|பேச[\\p{L}\\p{M}]*|யாரிட[\\p{L}\\p{M}]*|வாடிக்கையாளர்\\s+சேவை|அழை[\\p{L}\\p{M}]*|புகார்",
);

/** Requests looked for in a rude message the model called abuse. A negated or past one ("you never deliver") does not count. */
const NEGATED = "(?<!(?:not|never|don'?t|didn'?t|doesn'?t|won'?t|can'?t|cannot|couldn'?t)\\s+(?:\\p{L}+\\s+)?)";
const DELIVERY_REQUEST = word(
  `${NEGATED}(?:(?:re)?deliver|bring|send|re-?attempt)\\s+(?:it|my|the|this|again|now)|${NEGATED}(?:come|try|deliver)\\s+again` +
    "|(?:dobara|dubara|phir\\s+se)\\s+(?:bhej(?:o|\\s*do|iye)|aao|aana|try)|(?:दोबारा|फिर\\s+से)\\s+(?:भेजो|भेज\\s+दो|भेजिए|आओ|आना)|(?:மீண்டும்|மறுபடியும்)\\s+(?:வாருங்கள்|வாங்க|அனுப்புங்கள்|அனுப்புங்க)",
);
const ADDRESS_REQUEST = word(
  "(?:change|update|correct|wrong|new)\\s+(?:\\p{L}+\\s+){0,2}?(?:address|pin\\s?code)|(?:address|pin\\s?code)\\s+(?:is\\s+)?(?:wrong|incorrect|galat|badal\\p{L}*|change)|पता\\s+(?:गलत|बदल[\\p{L}\\p{M}]*)|முகவரி[\\p{L}\\p{M}]*\\s+(?:தவறு|மாற்ற[\\p{L}\\p{M}]*)",
);
const PERSON_REQUEST = word(
  "(?:get|give)\\s+me\\s+(?:a|an|your|the)\\s+(?:human|agent|manager|supervisor|person)|(?:talk|speak|connect\\s+me|transfer\\s+me)\\s+(?:to|with)|call\\s+me|(?:se|से)\\s+(?:baat|बात)\\s+(?:kar\\p{L}*|कर[\\p{L}\\p{M}]*)",
);
const CANCEL = word("cancel|refuse|कैंसिल|ரத்து");
/** Taken out before reading the rest: insults, and discount words that are not a demand (a demand was already declined). */
const NOISE = new RegExp(`${INSULT.source}|discount|refund|cashback|छूट|डिस्काउंट|रिफंड|தள்ளுபடி|ரீஃபண்ட்`, "giu");

/** Rudeness alone does not stop a real request: what a message the model called abuse asks for, or null. Starts nothing by itself: every action is still read back. */
function requestInRudeMessage(text: string, ctx: IntentContext): Intent | null {
  const rest = text.replace(/’/g, "'").replace(/\s+/g, " ").replace(NOISE, " ");
  const { intent } = classifySanitized(rest);
  if (intent === "prepaid" || intent === "rto_not_ordered" || intent === "rto_not_wanted") return intent;
  if (ctx.explicitAddress || ADDRESS_REQUEST.test(rest)) return "address_update";
  if (PERSON_REQUEST.test(rest)) return "human_request";
  if (CANCEL.test(rest)) return "unclear";
  if (ctx.explicitDay || DELIVERY_REQUEST.test(rest)) return "reattempt";
  return ctx.concession === "unclear" ? "unclear" : null; // "where is my refund": a question, not only an insult
}

export interface IntentContext {
  concession: ConcessionReading;
  /** The same message names an explicit delivery day, or an address parsed with high confidence. */
  explicitDay: boolean;
  explicitAddress: boolean;
  /** The previous answer already asked what the customer needs. */
  alreadyRedirected: boolean;
}

export function resolveIntent(sanitizedText: string, proposed: Intent, ctx: IntentContext): { intent: Intent; rule: IntentRule | null } {
  const text = sanitizedText.normalize("NFC").replace(/\u093C/g, "").replace(/⟦[^⟧]*⟧/g, " ");
  const keep = { intent: proposed, rule: null };

  // Insults and nothing else are abuse, not an opt-out. A rude message that also asks for something stays open.
  if ((proposed === "opt_out_natural_language" || proposed === "opt_out_command") && INSULT.test(text) && !CONTACT.test(text) && !OTHER_REQUEST.test(text) && ctx.concession !== "request" && !ctx.explicitDay && !ctx.explicitAddress)
    return { intent: "abuse", rule: "abuse_not_opt_out" };
  if (proposed === "discount_demand") return keep;

  const wantsPerson = proposed === "human_request" && PERSON.test(text);
  if (wantsPerson) return keep;

  if (ctx.concession === "request") return { intent: "discount_demand", rule: "concession_request" };
  if (proposed === "abuse") {
    const asked = requestInRudeMessage(text, ctx);
    if (!asked) return keep;
    // As below: an unclear discount mention must not start a payment or a return.
    const blocked = ctx.concession === "unclear" && (asked === "prepaid" || asked === "rto_not_ordered" || asked === "rto_not_wanted");
    return { intent: blocked ? "unclear" : asked, rule: "rude_request" };
  }
  // An unclear mention must not start a payment or a return; a clearly stated day or address still counts.
  if (ctx.concession === "unclear" && proposed !== "human_request" && !(proposed === "reattempt" && ctx.explicitDay) && !(proposed === "address_update" && ctx.explicitAddress))
    return { intent: "unclear", rule: "concession_unclear" };

  // A handoff ends the automated chat. With no sign of a person in the text, ask once; if it comes up again, honour it.
  if (proposed === "human_request" && !ctx.alreadyRedirected) return { intent: "off_topic", rule: "handoff_unconfirmed" };
  return keep;
}
