/**
 * Read-time masking for the console (M5.2, stage-3 assumption 7): nothing masked is stored. Message
 * text goes through the SAME deterministic tokenizer and fail-closed guard the model boundary uses,
 * so the masked view shows at most what a model could see; anything uncertain is withheld.
 */
import { scrub } from "../../domain/logging/logger";
import { extractSensitive } from "../../domain/privacy/extract";
import { assertSafeForLlm } from "../../domain/privacy/llm-guard";

export const WITHHELD = "[withheld: may contain personal details]";
const HIDDEN = "[hidden]";
const TOKEN = /⟦[A-Z0-9_]+⟧/g;

export const maskName = (n: string) => n.split(/\s+/).filter(Boolean).map((p) => `${p[0]}***`).join(" ");
export const maskPhone = (p: string) => `${"*".repeat(8)}${p.replace(/\D/g, "").slice(-2)}`;
export const maskPincode = (p: string) => `${p.slice(0, 3)}***`;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `sensitive`: every value known for this case. `withhold`: the text may be a free-form address. */
export function maskMessage(text: string, sensitive: readonly string[], withhold: boolean): string {
  if (withhold) return WITHHELD;
  const values = sensitive.map((v) => v.trim()).filter((v) => v.length >= 3);
  const parts = values.flatMap((v) => [v, ...v.split(/\s+/).filter((p) => p.length >= 3 && /\p{L}{3}/u.test(p))]);
  // Known values first, longest first, so a full address is replaced before its words.
  let out = text;
  for (const v of [...new Set(values)].sort((a, b) => b.length - a.length)) out = out.replace(new RegExp(escapeRe(v), "gi"), HIDDEN);
  const ex = extractSensitive(out, { awaitingField: null, knownValues: {} });
  if (ex.requiresStructuredCapture) return WITHHELD;
  out = ex.sanitizedText.replace(TOKEN, HIDDEN);
  try {
    assertSafeForLlm(out, values);
  } catch {
    return WITHHELD;
  }
  return scrub(out, parts.filter((p) => !/^(road|lane|street|near|nagar|flat|house)$/i.test(p))).replaceAll("[redacted]", HIDDEN);
}
