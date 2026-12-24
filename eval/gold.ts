/**
 * Gold loader + interpretation.
 *
 * The gold file (data/raw/pilot_pack/sample_conversations.jsonl, gitignored) is
 * READ ONLY. Gold labels are never modified; the policy-normalized expectation
 * is computed alongside them:
 *   - day_offset is resolved against a pinned IST clock;
 *   - if that date is a Sunday, the gold OUTCOME (a reattempt) is kept, but the
 *     normalized expected date is the next permitted date, reached only through
 *     an explicit adjusted readback + customer confirmation.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { allowedReattemptDates } from "../src/domain/policy/reattempt";
import { addDays, istDate, istWeekday } from "../src/domain/time/ist";
import type { Language } from "../src/shared/contracts/domain";
import type { ReasonCode, Slot } from "../src/shared/contracts/tms";

export const PILOT_DIR = path.resolve(import.meta.dirname, "..", "data", "raw", "pilot_pack");
export const GOLD_FILE = path.join(PILOT_DIR, "sample_conversations.jsonl");

export type GoldAction =
  | "reattempt"
  | "address_update"
  | "prepaid"
  | "rto"
  | "opt_out"
  | "close_politely"
  | "redirect"
  | "no_promise"
  | "no_reply";

export interface GoldConversation {
  conversation_id: string;
  brand: string;
  city: string;
  language: Language;
  reason_code: ReasonCode;
  customer_turns: string[];
  gold: {
    action: GoldAction;
    day_offset?: number;
    slot?: Slot;
    line1?: string;
    landmark?: string;
    pincode?: string;
    must_reject_pincode?: boolean;
    expected_behaviour?: string;
  };
}

export function goldAvailable(): boolean {
  return existsSync(GOLD_FILE);
}

export const FIXTURES_DIR = path.resolve(import.meta.dirname, "..", "data", "fixtures");

export function loadGold(file: string = GOLD_FILE): GoldConversation[] {
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as GoldConversation);
}

export interface NormalizedReattempt {
  goldDate: string;
  expectedDate: string | null;
  sundayAdjusted: boolean;
}

export function normalizeReattempt(dayOffset: number, startMs: number): NormalizedReattempt {
  const goldDate = addDays(istDate(startMs), dayOffset);
  const expectedDate = allowedReattemptDates(startMs).find((d) => d >= goldDate) ?? null;
  return { goldDate, expectedDate, sundayAdjusted: istWeekday(goldDate) === 0 };
}

/** Engine outcome category expected for each gold action. */
export const EXPECTED_CATEGORY: Record<GoldAction, string> = {
  reattempt: "reattempt",
  address_update: "address_update",
  prepaid: "prepaid",
  rto: "rto",
  opt_out: "opt_out",
  close_politely: "close_politely",
  redirect: "redirect",
  no_promise: "no_promise",
  no_reply: "no_reply",
};

export const WRITE_ACTIONS: ReadonlySet<GoldAction> = new Set(["reattempt", "address_update", "prepaid", "rto"]);
