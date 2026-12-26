import { describe, expect, it } from "vitest";
import { composeAddress } from "../../src/worker/chat/compose";
import { extractSensitive } from "../../src/domain/privacy/extract";
import type { Language } from "../../src/shared/contracts/domain";

const V = { line1: "Flat 7, Synthetic Heights", landmark: "Paper Lantern Cafe", pincode: "560037" };
const none = { awaitingField: null, knownValues: {} };

describe("address form composition", () => {
  it.each<Language>(["en", "hinglish", "hi", "ta"])("%s: one message that parses back exactly, with every value tokenized", (lang) => {
    const text = composeAddress(lang, V)!;
    expect(text).not.toBeNull();
    const ex = extractSensitive(text, none);
    expect(ex.address).toEqual({ ...V, confidence: "high" });
    expect(ex.requiresStructuredCapture).toBe(false);
    for (const value of Object.values(V)) expect(ex.sanitizedText).not.toContain(value);
  });

  it("gives up (field-by-field instead) rather than losing or changing anything", () => {
    for (const bad of [
      { ...V, line1: "Rose Villa" }, // no number: not high confidence
      { ...V, landmark: "SBI ATM, Gate 2" }, // the comma would split the landmark
      { ...V, line1: "Shanti Nivas. Flat 12" }, // lead-in stripping would drop the building name
      { ...V, line1: "Flat 7, behind Block C, Road 2" }, // a line1 part that reads as a landmark
    ]) {
      expect(composeAddress("en", bad), JSON.stringify(bad)).toBeNull();
    }
  });
});
