/** Ops console pure rules: session cookies, PII masking, the operator-send output guard. Synthetic data only. */
import { describe, expect, it } from "vitest";
import { signSession, verifySession } from "../../src/worker/console/session";
import { maskMessage, maskName, maskPhone, maskPincode, WITHHELD } from "../../src/worker/console/masking";
import { promisesForbiddenOffer } from "../../src/worker/console/output-guard";

const SECRET = "dGVzdC1vcHMtc2Vzc2lvbi0wMDAwMDAwMDAwMDAwMDA=";
const OTHER = "dGVzdC1kYXRhLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=";
const claims = { userId: "usr_a", tenantId: "tnt_a", epoch: 0, expiresAt: 2_000 };

describe("operator session token", () => {
  it("round-trips until it expires", async () => {
    const t = await signSession(SECRET, claims);
    expect(await verifySession(SECRET, t, 1_999)).toEqual(claims);
    expect(await verifySession(SECRET, t, 2_000)).toBeNull();
  });

  it("rejects tampering, a different secret and garbage", async () => {
    const t = await signSession(SECRET, claims);
    const [payload, sig] = t.split(".") as [string, string];
    const forged = btoa(JSON.stringify({ u: "usr_a", t: "tnt_b", e: 0, x: 2_000 })).replace(/=+$/, "");
    expect(await verifySession(SECRET, `${forged}.${sig}`, 1)).toBeNull();
    expect(await verifySession(SECRET, `${payload}.${sig.slice(0, -1)}${sig.endsWith("0") ? "1" : "0"}`, 1)).toBeNull();
    expect(await verifySession(OTHER, t, 1)).toBeNull();
    for (const bad of ["", "x", "a.b.c", "%%%.00"]) expect(await verifySession(SECRET, bad, 1)).toBeNull();
  });
});

describe("masking", () => {
  const known = ["Synthetic Person", "+919800001234", "12 Synthetic Lane", "Blue Temple", "560001"];
  const mask = (text: string, o: { withhold?: boolean } = {}) => maskMessage(text, known, o.withhold ?? false);

  it("masks names, phones and pincodes", () => {
    expect(maskName("Synthetic Person")).toBe("S*** P***");
    expect(maskPhone("+919800001234")).toBe("********34");
    expect(maskPincode("560001")).toBe("560***");
  });

  it("removes known values, phones, emails and long digit runs", () => {
    const out = mask("Hi Synthetic Person, call 98000 01234 or mail a.b@example.com about order 778899001122");
    expect(out).not.toMatch(/Synthetic|Person|98000|01234|example\.com|778899001122/);
    expect(out).toContain("about order");
  });

  it("withholds address-like text it cannot parse, and everything when the conversation collects addresses", () => {
    expect(mask("flat 9 Rose tower road, somewhere")).toBe(WITHHELD);
    expect(mask("opposite the old cinema", { withhold: true })).toBe(WITHHELD);
    expect(mask("tomorrow evening please")).toBe("tomorrow evening please");
  });
});

describe("operator send output guard (M6.3)", () => {
  it("blocks refund / discount / free delivery / cashback wording in 4 languages", () => {
    for (const t of ["We will refund you", "10% off next time", "FREE delivery for you", "cashback added", "aapko paisa wapas milega", "आपको रिफंड मिलेगा", "छूट मिलेगी", "தள்ளுபடி கிடைக்கும்", "ரீஃபண்ட்"]) {
      expect(promisesForbiddenOffer(t), t).toBe(true);
    }
  });
  it("lets ordinary messages through", () => {
    for (const t of ["We can deliver tomorrow evening.", "Please share your pincode.", "Feel free to reply here."]) expect(promisesForbiddenOffer(t), t).toBe(false);
  });
});
