/**
 * Reason-code normalization (R2). A TMS reason code is DATA: it is matched
 * exactly against the five documented codes and never guessed (no case folding,
 * no fuzzy matching). Anything else becomes "UNKNOWN" and is quarantined for
 * Ops, with the original value preserved in a bounded, PII-scrubbed form.
 */
import { scrub } from "../logging/logger";
import { REASON_CODES, type ReasonCode } from "../../shared/contracts/tms";

export type ReasonProblem = "EMPTY" | "MALFORMED" | "UNRECOGNIZED";

export interface NormalizedReason {
  code: ReasonCode | "UNKNOWN";
  known: boolean;
  problem: ReasonProblem | null;
  /** The original code (trimmed, control characters removed, digit runs masked, max 64 chars). */
  raw: string;
}

const KNOWN = new Set<string>(REASON_CODES);
const WELL_FORMED = /^[A-Z][A-Z0-9_]{0,63}$/;
export const MAX_RAW_REASON_LENGTH = 64;

export function normalizeReasonCode(value: unknown): NormalizedReason {
  if (value === null || value === undefined) return { code: "UNKNOWN", known: false, problem: "EMPTY", raw: "" };
  if (typeof value !== "string") return { code: "UNKNOWN", known: false, problem: "MALFORMED", raw: "" };
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (cleaned.length === 0) return { code: "UNKNOWN", known: false, problem: "EMPTY", raw: "" };
  if (KNOWN.has(cleaned)) return { code: cleaned as ReasonCode, known: true, problem: null, raw: cleaned };
  const raw = scrub(cleaned, []).slice(0, MAX_RAW_REASON_LENGTH);
  return { code: "UNKNOWN", known: false, problem: WELL_FORMED.test(cleaned) ? "UNRECOGNIZED" : "MALFORMED", raw };
}
