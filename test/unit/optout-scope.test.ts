import { describe, expect, it } from "vitest";
import {
  InMemorySuppressionStore,
  contactIdentityHmac,
  normalizePhone,
  resolveOptOutScope,
} from "../../src/domain/optout/scope";

const KEY = "dGVzdC1obWFjLWtleS0wMDAwMDAwMDAwMDAwMDAwMDA=";
const SENTINEL_PHONE = "9876500001"; // synthetic

describe("phone normalization", () => {
  it.each(["9876500001", "+91 98765 00001", "091-9876500001", "919876500001"])("%s -> 10 digits", (p) => {
    expect(normalizePhone(p)).toBe("9876500001");
  });
  it("rejects non-mobile numbers", () => {
    expect(normalizePhone("12345")).toBeNull();
    expect(normalizePhone("5876500001")).toBeNull();
  });
});

describe("production suppression identity: keyed HMAC of normalized phone, per tenant+brand", () => {
  it("never contains the plaintext phone and is stable across formats", async () => {
    const a = await contactIdentityHmac(KEY, "t1", "b1", "+91 98765 00001");
    const b = await contactIdentityHmac(KEY, "t1", "b1", SENTINEL_PHONE);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toContain(SENTINEL_PHONE);
  });
  it("differs across brands and tenants (brand/tenant scoped)", async () => {
    const a = await contactIdentityHmac(KEY, "t1", "b1", SENTINEL_PHONE);
    expect(await contactIdentityHmac(KEY, "t1", "b2", SENTINEL_PHONE)).not.toBe(a);
    expect(await contactIdentityHmac(KEY, "t2", "b1", SENTINEL_PHONE)).not.toBe(a);
  });
  it("depends on the secret key", async () => {
    const other = "b3RoZXIta2V5LTAwMDAwMDAwMDAwMDAwMDAwMDAwMDA=";
    expect(await contactIdentityHmac(other, "t1", "b1", SENTINEL_PHONE)).not.toBe(await contactIdentityHmac(KEY, "t1", "b1", SENTINEL_PHONE));
  });
});

describe("opt-out scope resolution", () => {
  it("production tenant -> contact scope, regardless of the eval flag", () => {
    expect(resolveOptOutScope({ tenantKind: "production", evalApiEnabled: true })).toBe("contact");
    expect(resolveOptOutScope({ tenantKind: "production", evalApiEnabled: false })).toBe("contact");
  });
  it("evaluator tenant -> shipment scope ONLY when EVAL_API_ENABLED=true", () => {
    expect(resolveOptOutScope({ tenantKind: "evaluator", evalApiEnabled: true })).toBe("shipment");
    expect(resolveOptOutScope({ tenantKind: "evaluator", evalApiEnabled: false })).toBe("contact");
  });
});

describe("suppression store semantics", () => {
  it("production: STOP on one shipment suppresses the same customer's other shipments in that brand", async () => {
    const s = new InMemorySuppressionStore();
    const h = await contactIdentityHmac(KEY, "t1", "b1", SENTINEL_PHONE);
    s.record({ tenantId: "t1", brandId: "b1", scope: "contact", contactHmac: h, shipmentId: "s1" });
    expect(s.isSuppressed({ tenantId: "t1", brandId: "b1", contactHmac: h, shipmentId: "s2" })).toBe(true);
    // different brand of the same tenant is not suppressed
    const h2 = await contactIdentityHmac(KEY, "t1", "b2", SENTINEL_PHONE);
    expect(s.isSuppressed({ tenantId: "t1", brandId: "b2", contactHmac: h2, shipmentId: "s3" })).toBe(false);
  });

  it("evaluator: the shared synthetic seed phone does NOT contaminate other evaluator shipments", async () => {
    const s = new InMemorySuppressionStore();
    const h = await contactIdentityHmac(KEY, "tev", "b1", SENTINEL_PHONE); // all sandbox NDRs share this phone
    s.record({ tenantId: "tev", brandId: "b1", scope: "shipment", contactHmac: h, shipmentId: "s1" });
    expect(s.isSuppressed({ tenantId: "tev", brandId: "b1", contactHmac: h, shipmentId: "s1" })).toBe(true);
    expect(s.isSuppressed({ tenantId: "tev", brandId: "b1", contactHmac: h, shipmentId: "s2" })).toBe(false);
  });

  it("recording is idempotent", () => {
    const s = new InMemorySuppressionStore();
    const rec = { tenantId: "t1", brandId: "b1", scope: "contact" as const, contactHmac: "a".repeat(64), shipmentId: "s1" };
    s.record(rec);
    s.record(rec);
    expect(s.count()).toBe(1);
  });
});
