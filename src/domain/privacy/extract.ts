/**
 * Deterministic local privacy + extraction layer (decision D-1).
 *
 * Runs on EVERY inbound message BEFORE any external AI call. It:
 *  1. captures a field directly when the conversation is waiting for one
 *     (structured capture — no AI involved);
 *  2. parses addresses with a per-language cue grammar
 *     ("near", "landmark", "ke paas", "के पास", "அருகில்", "pincode", "पिनकोड", "பின்கோடு");
 *  3. replaces every sensitive value with a typed placeholder token;
 *  4. masks phones, emails, long digit runs and known customer values anywhere;
 *  5. WITHHOLDS the whole message (no AI call) when it looks like an address
 *     that could not be parsed with high confidence — the caller must then ask
 *     for structured fields or escalate. Raw text is never a fallback.
 */
export type CapturableField = "line1" | "landmark" | "pincode";

export interface KnownSensitiveValues {
  name?: string;
  phone?: string;
  line1?: string;
  landmark?: string | null;
  city?: string;
  pincode?: string;
}

export interface ExtractionContext {
  awaitingField: CapturableField | null;
  knownValues: KnownSensitiveValues;
  /** Address values given earlier in this conversation (draft or pending readback). */
  givenAddress?: { line1?: string | null; landmark?: string | null; pincode?: string | null };
}

export type TokenKind = "LINE1" | "LANDMARK" | "PIN" | "PHONE" | "EMAIL" | "NAME" | "CITY" | "NUM";

export interface ExtractionResult {
  sanitizedText: string;
  /** token -> original value. Stays inside the trusted boundary. */
  vault: Map<string, { kind: TokenKind; value: string }>;
  address: { line1: string | null; landmark: string | null; pincode: string | null; confidence: "high" | "low" | "none" };
  fieldCapture: { field: CapturableField; value: string } | null;
  /** true => do NOT call the AI provider; ask for structured fields / escalate. */
  requiresStructuredCapture: boolean;
}

export const WITHHELD_TOKEN = "⟦WITHHELD_ADDRESS_TEXT⟧";

const PIN_RUN = /(?<!\d)\d{5,7}(?!\d)/g;
const PHONE = /(?:\+?\s?91[\s-]?|\b0)?(?<!\d)[6-9]\d{4}[\s-]?\d{5}(?!\d)/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const LONG_DIGITS = /(?<!\d)\d{5,}(?!\d)/g;
const ADDRESS_HINT =
  /\b(flat|house|h\.?\s?no|plot|door|block|sector|floor|apartment|apt|tower|towers|road|street|lane|nagar|colony|layout|phase|gali|marg|chowk|society)\b|मकान|फ्लैट|गली|सेक्टर|वीडு|வீடு|தெரு|நகர்/i;

const LANDMARK_PREFIX = /^\s*(?:near|landmark|opp(?:osite)?\.?|behind)\s+(.+?)\s*$/i;
const LANDMARK_SUFFIX = /^\s*(.+?)\s+(?:के\s+पास|ke\s+paas|ke\s+pass|அருகில்)\s*$/i;
const PIN_SEGMENT = /^\s*(?:pin\s*code|pincode|pin|पिनकोड|पिन|பின்கோடு)?\s*[:\-]?\s*(\d{5,7})\s*$/i;
const LEAD_IN = /^(?:it\s+is|it's|its|address\s+is|new\s+address\s+is|full\s+address\s*:?)\s+/i;

class Tokenizer {
  readonly vault = new Map<string, { kind: TokenKind; value: string }>();
  private readonly counters = new Map<TokenKind, number>();
  private readonly byValue = new Map<string, string>();
  token(kind: TokenKind, value: string): string {
    const k = `${kind}|${value.toLowerCase()}`;
    const existing = this.byValue.get(k);
    if (existing) return existing;
    const n = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, n);
    const t = `⟦${kind}_${n}⟧`;
    this.vault.set(t, { kind, value });
    this.byValue.set(k, t);
    return t;
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceAllCI(text: string, value: string, token: string): string {
  return text.replace(new RegExp(escapeRe(value), "gi"), token);
}

function stripLeadIn(first: string): string {
  // Keep only the text after the last sentence terminator in the first segment.
  const m = /^.*(?:[.।!?]\s+|:\s*)/s.exec(first);
  const tail = m ? first.slice(m[0].length) : first;
  return tail.replace(LEAD_IN, "").trim();
}

interface ParsedAddress {
  line1: string | null;
  landmark: string | null;
  pincode: string | null;
  confidence: "high" | "low" | "none";
}

export function parseAddress(text: string): ParsedAddress {
  const segments = text.split(/[,，]/);
  let landmarkIdx = -1;
  let landmark: string | null = null;
  segments.forEach((seg, i) => {
    if (landmarkIdx !== -1) return;
    const m = LANDMARK_PREFIX.exec(seg) ?? LANDMARK_SUFFIX.exec(seg);
    if (m && m[1]) {
      landmarkIdx = i;
      landmark = m[1].trim();
    }
  });
  const last = segments[segments.length - 1] ?? "";
  const pinMatch = PIN_SEGMENT.exec(last);
  const pincode = pinMatch?.[1] ?? null;

  let line1: string | null = null;
  if (landmarkIdx > 0) {
    const head = segments.slice(0, landmarkIdx);
    head[0] = stripLeadIn(head[0] ?? "");
    const joined = head.join(",").trim();
    line1 = joined.length > 0 ? joined : null;
  }

  const high =
    landmark !== null &&
    pincode !== null &&
    line1 !== null &&
    /\d/.test(line1) &&
    landmarkIdx === segments.length - 2;
  if (high) return { line1, landmark, pincode, confidence: "high" };
  const any = landmark !== null || pincode !== null;
  return { line1, landmark, pincode, confidence: any ? "low" : "none" };
}

function isAddressLike(text: string): boolean {
  PIN_RUN.lastIndex = 0;
  return (ADDRESS_HINT.test(text) && /\d/.test(text)) || PIN_RUN.test(text);
}

function maskGeneric(text: string, tk: Tokenizer, known: KnownSensitiveValues): string {
  let out = text;
  out = out.replace(EMAIL, (m) => tk.token("EMAIL", m));
  out = out.replace(PHONE, (m) => tk.token("PHONE", m.trim()));
  // Known customer values (from the protected NDR record), case-insensitive.
  const knownPairs: Array<[TokenKind, string | null | undefined]> = [
    ["LINE1", known.line1],
    ["LANDMARK", known.landmark],
    ["PIN", known.pincode],
    ["CITY", known.city],
    ["NAME", known.name],
  ];
  for (const [kind, v] of knownPairs) {
    if (v && v.trim().length >= 3) out = replaceAllCI(out, v.trim(), tk.token(kind, v.trim()));
  }
  if (known.name) {
    for (const part of known.name.split(/\s+/)) {
      if (part.length >= 3) out = out.replace(new RegExp(`\\b${escapeRe(part)}\\b`, "gi"), tk.token("NAME", part));
    }
  }
  if (known.phone) {
    const digits = known.phone.replace(/\D/g, "");
    if (digits.length >= 5) out = out.replace(new RegExp(digits.split("").join("[\\s-]?"), "g"), tk.token("PHONE", digits));
  }
  out = out.replace(LONG_DIGITS, (m) => tk.token("NUM", m));
  return out;
}

export function extractSensitive(text: string, ctx: ExtractionContext): ExtractionResult {
  const tk = new Tokenizer();
  const trimmed = text.trim();

  // 1. State-directed structured capture.
  if (ctx.awaitingField === "line1" || ctx.awaitingField === "landmark") {
    const value = trimmed;
    const kind: TokenKind = ctx.awaitingField === "line1" ? "LINE1" : "LANDMARK";
    const token = tk.token(kind, value);
    return {
      sanitizedText: token,
      vault: tk.vault,
      address: { line1: null, landmark: null, pincode: null, confidence: "none" },
      fieldCapture: value.length > 0 ? { field: ctx.awaitingField, value } : null,
      requiresStructuredCapture: false,
    };
  }
  if (ctx.awaitingField === "pincode") {
    const runs = trimmed.match(PIN_RUN) ?? [];
    if (runs.length === 1) {
      const pin = runs[0]!;
      const sanitized = maskGeneric(trimmed.replace(pin, tk.token("PIN", pin)), tk, ctx.knownValues);
      return {
        sanitizedText: sanitized,
        vault: tk.vault,
        address: { line1: null, landmark: null, pincode: pin, confidence: "none" },
        fieldCapture: { field: "pincode", value: pin },
        requiresStructuredCapture: false,
      };
    }
  }

  // 2. Address cue grammar.
  const parsed = parseAddress(trimmed);
  let sanitized = trimmed;
  if (parsed.confidence === "high") {
    sanitized = sanitized.replace(parsed.line1!, tk.token("LINE1", parsed.line1!));
    sanitized = sanitized.replace(parsed.landmark!, tk.token("LANDMARK", parsed.landmark!));
    sanitized = sanitized.replace(parsed.pincode!, tk.token("PIN", parsed.pincode!));
  }

  // 3. Generic masking.
  for (const [kind, v] of [["LINE1", ctx.givenAddress?.line1], ["LANDMARK", ctx.givenAddress?.landmark], ["PIN", ctx.givenAddress?.pincode]] as const) {
    if (v && v.trim().length >= 3) sanitized = replaceAllCI(sanitized, v.trim(), tk.token(kind, v.trim()));
  }
  sanitized = maskGeneric(sanitized, tk, ctx.knownValues);

  // 4. Withhold address-like text that was not parsed with high confidence.
  // Phones/emails are already tokenized and are not address evidence.
  const withoutContacts = trimmed.replace(EMAIL, " ").replace(PHONE, " ");
  const requiresStructuredCapture = parsed.confidence !== "high" && isAddressLike(withoutContacts);
  return {
    sanitizedText: requiresStructuredCapture ? WITHHELD_TOKEN : sanitized,
    vault: tk.vault,
    address: parsed,
    fieldCapture: null,
    requiresStructuredCapture,
  };
}
