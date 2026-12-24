import { describe, expect, it } from "vitest";
import { addDays, istDate, istWeekday, istHour } from "../../src/domain/time/ist";
import {
  allowedReattemptDates,
  planReattemptDate,
  validateReattempt,
} from "../../src/domain/policy/reattempt";

// Helpers: build an instant from an IST wall-clock time.
const ist = (isoLocal: string) => Date.parse(`${isoLocal}+05:30`);

describe("IST calendar helpers", () => {
  it("uses Asia/Kolkata, not UTC, for the calendar date", () => {
    // 2026-12-23 23:30 IST is still 2026-12-23 in IST but 18:00Z
    expect(istDate(ist("2026-12-23T23:30:00"))).toBe("2026-12-23");
    // 2026-12-24 00:10 IST is 2026-12-23T18:40Z — UTC date would be wrong.
    expect(istDate(ist("2026-12-24T00:10:00"))).toBe("2026-12-24");
    expect(istHour(ist("2026-12-24T00:10:00"))).toBe(0);
  });
  it("computes weekdays (0 = Sunday)", () => {
    expect(istWeekday("2026-12-27")).toBe(0);
    expect(istWeekday("2026-12-23")).toBe(3);
  });
  it("adds calendar days across month/year boundaries", () => {
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
  });
});

describe("reattempt window: today..today+3 IST, no Sunday, three slots", () => {
  const wed = ist("2026-12-23T10:00:00"); // Wednesday

  it("accepts same day and day+3 (inclusive)", () => {
    expect(validateReattempt({ date: "2026-12-23", slot: "evening" }, wed)).toEqual({ ok: true });
    expect(validateReattempt({ date: "2026-12-26", slot: "morning" }, wed)).toEqual({ ok: true });
  });
  it("rejects yesterday and day+4", () => {
    expect(validateReattempt({ date: "2026-12-22", slot: "morning" }, wed)).toMatchObject({ ok: false, code: "DATE_IN_PAST" });
    expect(validateReattempt({ date: "2026-12-28", slot: "morning" }, wed)).toMatchObject({ ok: false, code: "DATE_BEYOND_WINDOW" });
  });
  it("rejects Sunday even inside the window", () => {
    const fri = ist("2026-12-25T09:00:00");
    expect(validateReattempt({ date: "2026-12-27", slot: "morning" }, fri)).toMatchObject({ ok: false, code: "SUNDAY" });
  });
  it("rejects unknown slots and malformed dates", () => {
    expect(validateReattempt({ date: "2026-12-24", slot: "night" }, wed)).toMatchObject({ ok: false, code: "BAD_SLOT" });
    expect(validateReattempt({ date: "24-12-2026", slot: "morning" }, wed)).toMatchObject({ ok: false, code: "BAD_DATE_FORMAT" });
    expect(validateReattempt({ date: "2026-02-30", slot: "morning" }, wed)).toMatchObject({ ok: false, code: "BAD_DATE_FORMAT" });
  });
  it("uses the IST date at 00:10 IST (UTC still previous day)", () => {
    const justAfterMidnight = ist("2026-12-24T00:10:00");
    expect(validateReattempt({ date: "2026-12-23", slot: "morning" }, justAfterMidnight)).toMatchObject({ code: "DATE_IN_PAST" });
    expect(validateReattempt({ date: "2026-12-27", slot: "morning" }, justAfterMidnight)).toMatchObject({ code: "SUNDAY" });
  });
  it("lists allowed dates excluding Sunday", () => {
    expect(allowedReattemptDates(ist("2026-12-25T09:00:00"))).toEqual(["2026-12-25", "2026-12-26", "2026-12-28"]);
  });
});

describe("relative-date planning never silently submits Sunday", () => {
  it("tomorrow / day after resolve against IST today", () => {
    const wed = ist("2026-12-23T10:00:00");
    expect(planReattemptDate("tomorrow", wed)).toEqual({ requested: "2026-12-24", proposed: "2026-12-24", adjusted: false });
    expect(planReattemptDate("day_after", wed)).toEqual({ requested: "2026-12-25", proposed: "2026-12-25", adjusted: false });
  });
  it("Friday + day_after = Sunday -> proposes Monday, flagged as adjusted (needs confirmation)", () => {
    const fri = ist("2026-12-25T10:00:00");
    expect(planReattemptDate("day_after", fri)).toEqual({ requested: "2026-12-27", proposed: "2026-12-28", adjusted: true });
  });
  it("Saturday + tomorrow = Sunday -> proposes Monday", () => {
    const sat = ist("2026-12-26T10:00:00");
    expect(planReattemptDate("tomorrow", sat)).toEqual({ requested: "2026-12-27", proposed: "2026-12-28", adjusted: true });
  });
  it("unspecified day returns null proposal", () => {
    expect(planReattemptDate("unspecified", ist("2026-12-23T10:00:00"))).toEqual({ requested: null, proposed: null, adjusted: false });
  });
});
