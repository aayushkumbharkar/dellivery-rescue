/**
 * Opt-out detection.
 *
 * 1. Gold-set STOP command (D-2): ONLY a message that equals "STOP" after
 *    whitespace trimming and case normalization. Detected before any other intent.
 * 2. Natural-language opt-out: a separate, high-precision lexicon of explicit
 *    "stop messaging me" requests. It must not match abuse such as
 *    "stop wasting my time". Deliberately conservative; reviewed in Stage 4.
 */
export function isStandaloneStop(text: string): boolean {
  return text.trim().toUpperCase() === "STOP";
}

const NL_OPT_OUT_PATTERNS: RegExp[] = [
  // English: explicit cessation of messages/contact
  /\b(stop|quit)\s+(sending|messaging|texting|contacting|calling)\b/i,
  /\b(don'?t|do not|never)\s+(message|text|contact|msg|call)\s+me\b/i,
  /\bunsubscribe\b/i,
  /\bopt[\s-]?out\b/i,
  // Hinglish (Roman)
  /\b(bhejna|bhejo|message|msg|sms)\s+(band\s+karo|mat\s+bhejo|mat\s+karo)\b/i,
  /\b(message|msg|sms)\s+mat\s+(bhejo|karo)\b/i,
  // Hindi (Devanagari)
  /(मैसेज|संदेश)\s*(मत|न)\s*(भेजो|भेजें|भेजिए)/,
  /(मैसेज|संदेश)\s*भेजना\s*बंद\s*(करो|करें|कीजिए)/,
  // Tamil
  /(மெசேஜ்|செய்தி)\s*(அனுப்ப\s*வேண்டாம்|அனுப்பாதீர்கள்)/,
];

export function detectNaturalLanguageOptOut(text: string): boolean {
  if (isStandaloneStop(text)) return false; // handled by the command path
  return NL_OPT_OUT_PATTERNS.some((re) => re.test(text));
}
