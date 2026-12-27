/** M3.1: every NDR reason opens with its own next step, in all four languages. */
import { describe, expect, it } from "vitest";
import { T } from "../../src/domain/conversation/templates";
import { promisesForbiddenOffer } from "../../src/worker/console/output-guard";

const REASONS = ["CUSTOMER_NOT_REACHABLE", "ADDRESS_ISSUE", "FUTURE_DELIVERY_REQUESTED", "CUSTOMER_REFUSED", "COD_NOT_READY"] as const;
const SCRIPT = { en: /^[\x20-\x7e]+$/, hinglish: /^[\x20-\x7e]+$/, hi: /[\u0900-\u097F]/, ta: /[\u0B80-\u0BFF]/ } as const;

describe.each(["en", "hinglish", "hi", "ta"] as const)("openers in %s", (lang) => {
  const all = REASONS.map((r) => T.opener(lang, "Synthetic Brand", r));
  it("are different for every reason, name the brand and use the right script", () => {
    expect(new Set(all).size).toBe(REASONS.length);
    for (const text of all) {
      expect(text).toContain("Synthetic Brand");
      expect(text).toMatch(SCRIPT[lang]);
    }
  });
  it("promise nothing the policy forbids", () => {
    for (const text of all) expect(promisesForbiddenOffer(text), text).toBe(false);
  });
});
