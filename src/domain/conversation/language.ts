/** Deterministic language/script detection over customer text (placeholder tokens ignored). */
import type { Language, Script } from "../../shared/contracts/domain";

const TOKEN = /⟦[A-Z0-9_]+⟧/g;
const DEVANAGARI = /[\u0900-\u097F]/g;
const TAMIL = /[\u0B80-\u0BFF]/g;
const LATIN = /[A-Za-z]/g;

/** Romanized-Hindi function/content words seen in Hinglish customer text. Excludes English homographs. */
const HINGLISH_CUES = new Set(
  ("haan han nahi nahin hai hain tha thi kal parso aaj karo kar karna bhej bhejo bhejna chahiye kya kaun tum aap " +
    "mein mai main ghar theek thik sahi abhi toh lunga lungi pehle galat paas bhaiya subah shaam dopahar wapas jao " +
    "le lo do dijiye kijiye mera meri mujhe batao accha acha ek jeeta pagal kyun baar dimaag khao bekaar band hoon sakta sakti")
    .split(" "),
);
const AMBIGUOUS_EN = new Set(["do", "main", "band", "le", "ek"]);

export function detectScript(text: string): Script | null {
  const t = text.replace(TOKEN, " ");
  const d = t.match(DEVANAGARI)?.length ?? 0;
  const ta = t.match(TAMIL)?.length ?? 0;
  const l = t.match(LATIN)?.length ?? 0;
  if (d === 0 && ta === 0 && l === 0) return null;
  // Native script wins whenever present: Latin addresses are embedded in Hindi/Tamil messages.
  if (ta > 0 && ta >= d) return "tamil";
  if (d > 0) return "devanagari";
  return "latin";
}

/**
 * Returns the language signalled by the text, or null when there is no usable
 * signal (e.g. "STOP", "ok", digits) so the conversation keeps its language.
 */
export function detectLanguage(text: string): Language | null {
  const script = detectScript(text);
  if (script === "tamil") return "ta";
  if (script === "devanagari") return "hi";
  if (script === null) return null;
  const words = text
    .replace(TOKEN, " ")
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean);
  if (words.length < 2) return null;
  const strong = words.filter((w) => HINGLISH_CUES.has(w) && !AMBIGUOUS_EN.has(w)).length;
  return strong >= 1 ? "hinglish" : "en";
}

export function scriptForLanguage(lang: Language): Script {
  return lang === "hi" ? "devanagari" : lang === "ta" ? "tamil" : "latin";
}
