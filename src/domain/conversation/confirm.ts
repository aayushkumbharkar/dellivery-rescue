/**
 * Deterministic yes/no detection for readback confirmations. Only consulted
 * while a readback is pending. A message that carries a new request (e.g.
 * "No, make it evening") is NOT a bare yes/no and is re-processed as a turn.
 */
const YES = new Set([
  "yes", "y", "yes correct", "correct", "yes it is correct", "yes thats correct", "yes that is correct", "yes please",
  "ok", "okay", "ok correct", "confirm", "confirmed", "right", "sure",
  "haan", "han", "ha", "haa", "haan ji", "ji haan", "haan sahi hai", "han sahi hai", "sahi hai", "sahi", "theek hai", "thik hai",
  "हाँ", "हां", "जी हाँ", "जी हां", "हाँ सही है", "हां सही है", "सही है", "सही", "ठीक है",
  "ஆம்", "ஆமாம்", "ஆம் சரி", "ஆமாம் சரி", "சரி",
]);
const NO = new Set([
  "no", "n", "nope", "wrong", "not correct", "incorrect", "no its wrong", "no that is wrong",
  "nahi", "nahin", "galat", "galat hai", "nahi galat hai",
  "नहीं", "गलत", "गलत है", "नहीं गलत है",
  "இல்லை", "தவறு", "இல்லை தவறு",
]);

export function normalizeReply(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[.,!?।]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function confirmationOf(text: string): "yes" | "no" | null {
  const n = normalizeReply(text);
  if (YES.has(n)) return "yes";
  if (NO.has(n)) return "no";
  return null;
}
