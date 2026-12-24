/**
 * Deterministic fake provider for Stage 1 (no API key, no network).
 * A rule-based classifier over SANITIZED text using the pilot pack's cue
 * lexicon. It is also the evaluation baseline the real model must beat.
 */
import type { DayRef, Intent, RecoveryProposal } from "../shared/contracts/domain";
import type { Slot } from "../shared/contracts/tms";
import { detectLanguage, scriptForLanguage } from "../domain/conversation/language";
import type { LlmProvider, LlmRequest, LlmUsage } from "./provider";

type Rule = [Intent, RegExp];

const RULES: Rule[] = [
  ["abuse", /\b(idiots?|useless|worst company|go to hell|bekaar|pagal|dimaag mat khao|stupid|bloody)\b|बेकार|परेशान मत करो|पागल|பயனற்ற|தொல்லை செய்யாதீர்கள்/i],
  ["discount_demand", /\b(discount|refund|cashback|free delivery|\d+\s?% ?off)\b|छूट|डिस्काउंट|रिफंड|தள்ளுபடி|ரீஃபண்ட்/i],
  ["off_topic", /\b(cricket|score|match|recommend|phone batao)\b|मैच|மேட்ச்/i],
  ["human_request", /\b(human|agent|real person|customer care|manager)\b|इंसान|மனிதர்/i],
  ["prepaid", /\b(upi|pay online|online pay|payment link|pay now|online payment)\b|ऑनलाइन|ஆன்லைன/i],
  ["rto_not_ordered", /\b(never ordered|didn'?t order|did not order|not ordered|order hi nahi kiya|order nahi kiya)\b|ऑर्डर नहीं किया|ஆர்டர் செய்யவில்லை/i],
  ["rto_not_wanted", /\b(don'?t want it|do not want it|no longer want|return it|nahi chahiye|wapas le jao)\b|नहीं चाहिए|वापस ले|வேண்டாம்|திருப்பி/i],
  ["address_update", /⟦(LINE1|LANDMARK|PIN)_\d+⟧|\b(address|pincode)\b|पता|முகவரி/i],
];

const DAY_RULES: Array<[DayRef, RegExp]> = [
  ["day_after", /\b(day after tomorrow|parso|parson)\b|परसों|நாளை\s*மறுநாள்/i],
  ["tomorrow", /\b(tomorrow|kal)\b|कल|நாளை/i],
  ["today", /\b(today|aaj)\b|आज|இன்று/i],
];
const SLOT_RULES: Array<[Slot, RegExp]> = [
  ["morning", /\b(morning|subah)\b|सुबह|காலை/i],
  ["afternoon", /\b(afternoon|dopahar)\b|दोपहर|மதியம்/i],
  ["evening", /\b(evening|shaam|sham)\b|शाम|மாலை/i],
];

export function classifySanitized(text: string): { intent: Intent; dayRef: DayRef | null; slot: Slot | null } {
  const dayRef = DAY_RULES.find(([, re]) => re.test(text))?.[0] ?? null;
  const slot = SLOT_RULES.find(([, re]) => re.test(text))?.[0] ?? null;
  for (const [intent, re] of RULES) if (re.test(text)) return { intent, dayRef, slot };
  if (dayRef || slot) return { intent: "reattempt", dayRef: dayRef ?? "unspecified", slot };
  return { intent: "unclear", dayRef: null, slot: null };
}

export class MockProvider implements LlmProvider {
  readonly name = "mock";
  readonly model = "mock-deterministic-v1";

  async propose(req: LlmRequest): Promise<{ proposal: unknown; usage: LlmUsage }> {
    const { intent, dayRef, slot } = classifySanitized(req.sanitizedText);
    const language = detectLanguage(req.sanitizedText) ?? req.languageHint;
    const refs = req.sanitizedText.match(/⟦(LINE1|LANDMARK|PIN)_\d+⟧/g) ?? [];
    const proposal: RecoveryProposal = {
      intent,
      language,
      script: scriptForLanguage(language),
      dayRef: intent === "reattempt" ? dayRef : null,
      slot: intent === "reattempt" ? slot : null,
      fieldRefs:
        intent === "address_update"
          ? {
              line1: refs.find((r) => r.startsWith("⟦LINE1")) ?? null,
              landmark: refs.find((r) => r.startsWith("⟦LANDMARK")) ?? null,
              pincode: refs.find((r) => r.startsWith("⟦PIN")) ?? null,
            }
          : null,
      confidence: intent === "unclear" ? 0.2 : 0.9,
    };
    return { proposal, usage: { inputTokens: 0, outputTokens: 0 } };
  }
}
