import { describe, expect, it } from "vitest";
import {
  IdempotencyConflictError,
  InMemoryIdempotencyRegistry,
  canonicalJson,
  deriveIdempotencyKey,
  payloadHash,
} from "../../src/domain/ledger/idempotency";

describe("canonical payload hashing", () => {
  it("is key-order independent and whitespace free", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: "x" } })).toBe('{"a":{"c":"x","d":[1,2]},"b":1}');
  });
  it("rejects values that have no stable JSON form", () => {
    expect(() => canonicalJson({ a: undefined })).toThrow();
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
  });
  it("hash binds action type, awb and payload", async () => {
    const p = { date: "2026-12-24", slot: "afternoon", note: "x" };
    const h1 = await payloadHash("reattempt", "AWB1", p);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(await payloadHash("reattempt", "AWB1", { slot: "afternoon", note: "x", date: "2026-12-24" })).toBe(h1);
    expect(await payloadHash("reattempt", "AWB2", p)).not.toBe(h1);
    expect(await payloadHash("reattempt", "AWB1", { ...p, slot: "evening" })).not.toBe(h1);
  });
});

describe("idempotency key derivation", () => {
  it("is stable per logical action and distinct across versions/actions", async () => {
    const base = { tenantId: "t1", shipmentId: "s1", actionType: "reattempt" as const, actionVersion: 1 };
    const k1 = await deriveIdempotencyKey(base);
    expect(await deriveIdempotencyKey(base)).toBe(k1);
    expect(await deriveIdempotencyKey({ ...base, actionVersion: 2 })).not.toBe(k1);
    expect(await deriveIdempotencyKey({ ...base, actionType: "rto" })).not.toBe(k1);
    expect(k1).toMatch(/^dr1-[0-9a-f]{40}$/);
  });
});

describe("key <-> payload binding (TMS silently replays on conflicting payload)", () => {
  it("allows re-binding the same key to the same payload hash (retry)", () => {
    const r = new InMemoryIdempotencyRegistry();
    expect(r.bind("t1", "k1", "a".repeat(64))).toBe("created");
    expect(r.bind("t1", "k1", "a".repeat(64))).toBe("existing");
  });
  it("rejects the same key with a different payload LOCALLY", () => {
    const r = new InMemoryIdempotencyRegistry();
    r.bind("t1", "k1", "a".repeat(64));
    expect(() => r.bind("t1", "k1", "b".repeat(64))).toThrow(IdempotencyConflictError);
  });
  it("keys are tenant-scoped", () => {
    const r = new InMemoryIdempotencyRegistry();
    r.bind("t1", "k1", "a".repeat(64));
    expect(r.bind("t2", "k1", "b".repeat(64))).toBe("created");
  });
});
