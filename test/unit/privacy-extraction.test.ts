import { describe, expect, it } from "vitest";
import { extractSensitive } from "../../src/domain/privacy/extract";
import { SENTINEL, SENTINEL_KNOWN, findSentinels } from "../support/sentinels";

const ctx = { awaitingField: null, knownValues: SENTINEL_KNOWN } as const;
const { line1: L, landmark: M, pincode: P } = SENTINEL;

describe("deterministic address extraction — gold template shapes, all four languages", () => {
  const cases: Array<[string, string]> = [
    ["en near", `The address is wrong. It is ${L}, near ${M}, pincode ${P}`],
    ["en landmark", `House no is missing. Full address: ${L}, landmark ${M}, ${P}`],
    ["hi", `पता गलत है। ${L}, ${M} के पास, पिनकोड ${P}`],
    ["hinglish paas", `Address galat hai. ${L}, ${M} ke paas, pincode ${P}`],
    ["hinglish landmark", `Ghar ka number missing tha. ${L}, landmark ${M}, pin ${P}`],
    ["ta", `முகவரி தவறு. ${L}, ${M} அருகில், பின்கோடு ${P}`],
  ];
  it.each(cases)("%s: extracts line1/landmark/pincode with high confidence and masks them", (_n, text) => {
    const r = extractSensitive(text, ctx);
    expect(r.address).toEqual({ line1: L, landmark: M, pincode: P, confidence: "high" });
    expect(r.requiresStructuredCapture).toBe(false);
    expect(findSentinels(r.sanitizedText)).toEqual([]);
    expect(r.sanitizedText).toContain("⟦LINE1_1⟧");
    expect(r.sanitizedText).toContain("⟦LANDMARK_1⟧");
    expect(r.sanitizedText).toContain("⟦PIN_1⟧");
  });

  it("a malformed 5-digit PIN is extracted (for rejection) and masked", () => {
    const r = extractSensitive(`The address is wrong. It is ${L}, near ${M}, pincode ${SENTINEL.badPincode}`, ctx);
    expect(r.address.pincode).toBe(SENTINEL.badPincode);
    expect(findSentinels(r.sanitizedText)).toEqual([]);
  });
});

describe("uncertain multilingual address extraction never falls back to raw text", () => {
  it.each([
    `my address is ${L} opposite the big temple`,
    `mera ghar ${L} mein hai`,
    `पता है ${L}`,
    `${L}`,
  ])("%j -> structured capture required, nothing sensitive in sanitized text", (text) => {
    const r = extractSensitive(text, { awaitingField: null, knownValues: {} });
    expect(r.requiresStructuredCapture).toBe(true);
    expect(r.address.confidence).not.toBe("high");
    expect(findSentinels(r.sanitizedText)).toEqual([]);
  });
});

describe("state-directed field capture (structured fields)", () => {
  it("awaiting line1: the whole message is captured as line1", () => {
    const r = extractSensitive(`  ${L}  `, { awaitingField: "line1", knownValues: {} });
    expect(r.fieldCapture).toEqual({ field: "line1", value: L });
    expect(r.sanitizedText).toBe("⟦LINE1_1⟧");
  });
  it("awaiting pincode: 'Sorry, it is 560099' captures the pincode", () => {
    for (const t of [`Sorry, it is ${P}`, `माफ़ कीजिए, ${P} है`, `மன்னிக்கவும், ${P}`, `Sorry, ${P} hai`]) {
      const r = extractSensitive(t, { awaitingField: "pincode", knownValues: {} });
      expect(r.fieldCapture).toEqual({ field: "pincode", value: P });
      expect(findSentinels(r.sanitizedText)).toEqual([]);
    }
  });
});

describe("other identifiers and known customer values are masked anywhere", () => {
  it("phones, emails, long digit runs and known name/city/address are replaced", () => {
    const text = `Call me on +91 ${SENTINEL.phone.slice(0, 5)} ${SENTINEL.phone.slice(5)} or ${SENTINEL.email}. I am ${SENTINEL.name} from ${SENTINEL.city}, ref 123456789`;
    const r = extractSensitive(text, ctx);
    expect(findSentinels(r.sanitizedText)).toEqual([]);
    expect(r.sanitizedText).not.toMatch(/\d{5,}/);
    expect(r.sanitizedText).toContain("⟦PHONE_1⟧");
    expect(r.sanitizedText).toContain("⟦EMAIL_1⟧");
  });
  it("non-sensitive delivery talk passes through unchanged", () => {
    const t = "Sorry phone band tha. parso shaam ko bhej do";
    expect(extractSensitive(t, { awaitingField: null, knownValues: {} }).sanitizedText).toBe(t);
  });
});
