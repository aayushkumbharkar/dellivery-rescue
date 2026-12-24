/**
 * Reattempt policy (client brief + live TMS): today..today+3 calendar days in
 * Asia/Kolkata, inclusive; Sunday excluded; slots morning|afternoon|evening.
 * A date is never silently changed: an adjusted proposal must be confirmed.
 */
import { SLOTS, type Slot } from "../../shared/contracts/tms";
import type { DayRef } from "../../shared/contracts/domain";
import { addDays, dayDiff, istDate, istWeekday, isValidCalendarDate } from "../time/ist";

export const REATTEMPT_WINDOW_DAYS = 3;

export type ReattemptValidation =
  | { ok: true }
  | { ok: false; code: "BAD_DATE_FORMAT" | "DATE_IN_PAST" | "DATE_BEYOND_WINDOW" | "SUNDAY" | "BAD_SLOT" };

export function isSlot(s: string): s is Slot {
  return (SLOTS as readonly string[]).includes(s);
}

export function validateReattempt(req: { date: string; slot: string }, nowMs: number): ReattemptValidation {
  if (!isValidCalendarDate(req.date)) return { ok: false, code: "BAD_DATE_FORMAT" };
  const offset = dayDiff(istDate(nowMs), req.date);
  if (offset < 0) return { ok: false, code: "DATE_IN_PAST" };
  if (offset > REATTEMPT_WINDOW_DAYS) return { ok: false, code: "DATE_BEYOND_WINDOW" };
  if (istWeekday(req.date) === 0) return { ok: false, code: "SUNDAY" };
  if (!isSlot(req.slot)) return { ok: false, code: "BAD_SLOT" };
  return { ok: true };
}

export function allowedReattemptDates(nowMs: number): string[] {
  const today = istDate(nowMs);
  const out: string[] = [];
  for (let i = 0; i <= REATTEMPT_WINDOW_DAYS; i++) {
    const d = addDays(today, i);
    if (istWeekday(d) !== 0) out.push(d);
  }
  return out;
}

export interface ReattemptDatePlan {
  requested: string | null;
  /** First permissible date >= requested inside the window, or null. */
  proposed: string | null;
  /** true when proposed !== requested — the customer must confirm the change. */
  adjusted: boolean;
}

const DAY_REF_OFFSET: Record<Exclude<DayRef, "unspecified">, number> = { today: 0, tomorrow: 1, day_after: 2 };

export function planReattemptDate(dayRef: DayRef, nowMs: number): ReattemptDatePlan {
  if (dayRef === "unspecified") return { requested: null, proposed: null, adjusted: false };
  const requested = addDays(istDate(nowMs), DAY_REF_OFFSET[dayRef]);
  const proposed = allowedReattemptDates(nowMs).find((d) => d >= requested) ?? null;
  return { requested, proposed, adjusted: proposed !== requested };
}
