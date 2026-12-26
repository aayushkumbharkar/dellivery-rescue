/** The address form as ONE message the local cue grammar reads back exactly (see address.ts). Pure. */
import { detectLanguage } from "../../domain/conversation/language";
import { parseAddress } from "../../domain/privacy/extract";
import type { ChatAddressRequest } from "../../shared/contracts/chat";
import type { Language } from "../../shared/contracts/domain";

const COMPOSE: Record<Language, (line1: string, landmark: string, pincode: string) => string> = {
  en: (a, l, p) => `${a}, near ${l}, ${p}`,
  hinglish: (a, l, p) => `${a}, ${l} ke paas, pincode ${p}`,
  hi: (a, l, p) => `${a}, ${l} के पास, पिनकोड ${p}`,
  ta: (a, l, p) => `${a}, ${l} அருகில், பின்கோடு ${p}`,
};

/** The single-message form, or null when the engine would not read it back exactly. */
export function composeAddress(language: Language, v: Required<ChatAddressRequest>): string | null {
  const text = COMPOSE[language](v.line1, v.landmark, v.pincode);
  const parsed = parseAddress(text);
  const exact = parsed.confidence === "high" && parsed.line1 === v.line1 && parsed.landmark === v.landmark && parsed.pincode === v.pincode;
  const detected = detectLanguage(text);
  return exact && (detected === null || detected === language) ? text : null;
}
