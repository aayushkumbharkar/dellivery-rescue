import { describe, expect, it } from "vitest";
import { detectNaturalLanguageOptOut, isStandaloneStop } from "../../src/domain/policy/stop";

describe("standalone STOP command (D-2)", () => {
  it.each(["STOP", "stop", "  Stop \n", "\tsToP"])("%j is a STOP command", (t) => {
    expect(isStandaloneStop(t)).toBe(true);
  });
  it.each([
    "You people are useless idiots, stop wasting my time", // gold abuse case shape
    "stop bhejna band karo",
    "STOP!",
    "please stop",
    "STOP STOP",
    "S T O P",
    "",
  ])("%j is NOT the standalone STOP command", (t) => {
    expect(isStandaloneStop(t)).toBe(false);
  });
});

describe("natural-language opt-out is a separate, explicitly tested policy", () => {
  it.each([
    "stop bhejna band karo",
    "Please stop sending me messages",
    "don't message me again",
    "unsubscribe",
    "message mat bhejo",
    "मुझे मैसेज मत भेजो",
    "மெசேஜ் அனுப்ப வேண்டாம்",
  ])("%j is an explicit request to stop messages", (t) => {
    expect(detectNaturalLanguageOptOut(t)).toBe(true);
  });
  it.each([
    "You people are useless idiots, stop wasting my time",
    "Tum log bekaar ho, dimaag mat khao",
    "Don't stop the delivery, deliver tomorrow",
    "STOP",
  ])("%j is not a natural-language opt-out", (t) => {
    expect(detectNaturalLanguageOptOut(t)).toBe(false);
  });
});
