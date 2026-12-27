/**
 * D1ActionLedger against real local D1 (workerd): atomic claims under
 * concurrency, key/payload binding, opt-out/RTO rules, metadata, recovery
 * claims, persistence across a new ledger instance (restart), and the full
 * ActionExecutor running on D1. Synthetic data only.
 */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { ActionExecutor } from "../../src/domain/ledger/executor";
import { IdempotencyConflictError } from "../../src/domain/ledger/idempotency";
import { LedgerConstraintError, type NewAction } from "../../src/domain/ledger/ledger";
import { FakeClock } from "../../src/domain/time/ist";
import { D1ActionLedger } from "../../src/worker/db/d1-action-ledger";
import { FakeTms } from "../support/fake-tms";

const NOW = Date.parse("2026-12-23T10:00:00+05:30");
const uid = (p: string) => `${p}_${crypto.randomUUID().replaceAll("-", "")}`;
const H = (c: string) => c.repeat(64);
const ledger = () => new D1ActionLedger(env.DB, env.DATA_ENCRYPTION_KEY!);

interface W {
  tenant: string;
  shipment: string;
  kase: string;
  awb: string;
}

async function world(): Promise<W> {
  const tenant = uid("t");
  const brand = uid("b");
  const shipment = uid("s");
  const kase = uid("c");
  const awb = uid("DLVS");
  await env.DB.batch([
    env.DB.prepare("INSERT INTO tenants (id, kind, name, created_at) VALUES (?, 'production', 'T', ?)").bind(tenant, NOW),
    env.DB.prepare("INSERT INTO brands (id, tenant_id, name, created_at) VALUES (?, ?, 'B', ?)").bind(brand, tenant, NOW),
    env.DB.prepare("INSERT INTO shipments (id, tenant_id, brand_id, awb, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'NDR', ?, ?)").bind(shipment, tenant, brand, awb, NOW, NOW),
    env.DB.prepare(
      `INSERT INTO ndr_cases (id, tenant_id, shipment_id, ndr_id, attempt_no, reason_code, attempted_at, source, content_hash, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 'CUSTOMER_NOT_REACHABLE', 'x', 'poll', ?, 'open', ?, ?)`,
    ).bind(kase, tenant, shipment, uid("ndr"), H("c"), NOW, NOW),
  ]);
  return { tenant, shipment, kase, awb };
}

let n = 0;
function na(w: W, o: Partial<NewAction> = {}): NewAction {
  n++;
  return {
    tenantId: w.tenant,
    shipmentId: w.shipment,
    awb: w.awb,
    caseId: w.kase,
    actionType: "address_update",
    idempotencyKey: `dr1-test-${n}-${crypto.randomUUID()}`,
    payloadHash: H((n % 10).toString()),
    createdBy: "agent",
    actionVersion: 1,
    payload: { line1: "707 Sentinel Towers", landmark: "Gate 2", city: "Testpur", pincode: "560001" },
    leaseUntil: NOW + 120_000,
    now: NOW,
    ...o,
  };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "OK";
  } catch (e) {
    if (e instanceof LedgerConstraintError) return e.code;
    if (e instanceof IdempotencyConflictError) return "IDEMPOTENCY_CONFLICT";
    throw e;
  }
}

describe("D1ActionLedger: create, binding, persistence", () => {
  it("round-trips a record; payload is stored only as ciphertext", async () => {
    const w = await world();
    const a = await ledger().create(na(w));
    expect(a).toMatchObject({ status: "pending", attempts: 0, consumedAt: null, attemptsMeta: [], verification: null });
    const raw = await env.DB.prepare("SELECT payload_ct FROM shipment_actions WHERE id = ?").bind(a.id).first<{ payload_ct: string }>();
    expect(raw!.payload_ct.startsWith("v1.")).toBe(true);
    expect(raw!.payload_ct).not.toContain("Sentinel");
    // "Restart": a brand-new ledger instance reads the same durable row.
    const again = await ledger().get(a.id);
    expect(again?.payload).toEqual(a.payload);
  });

  it("payload ciphertext is bound to its row (copying it to another row fails to decrypt)", async () => {
    const w = await world();
    const a = await ledger().create(na(w));
    const b = await ledger().create(na(w, { actionType: "opt_out", payload: {} }));
    await env.DB.prepare("UPDATE shipment_actions SET payload_ct = (SELECT payload_ct FROM shipment_actions WHERE id = ?) WHERE id = ?").bind(a.id, b.id).run();
    await expect(ledger().get(b.id)).rejects.toThrow();
  });

  it("same key + same payload -> DUPLICATE_VERSION; same key + different payload -> conflict before insert", async () => {
    const w = await world();
    const first = na(w);
    await ledger().create(first);
    expect(await code(ledger().create({ ...first, actionVersion: 2 }))).toBe("DUPLICATE_VERSION");
    expect(await code(ledger().assertBinding(w.tenant, first.idempotencyKey, H("f")))).toBe("IDEMPOTENCY_CONFLICT");
    expect(await code(ledger().create({ ...first, payloadHash: H("f"), actionVersion: 3 }))).toBe("IDEMPOTENCY_CONFLICT");
    const { results } = await env.DB.prepare("SELECT id FROM shipment_actions WHERE shipment_id = ?").bind(w.shipment).all();
    expect(results).toHaveLength(1);
  });

  it("nextVersion is max + 1 per shipment and type", async () => {
    const w = await world();
    const l = ledger();
    expect(await l.nextVersion(w.tenant, w.shipment, "reattempt")).toBe(1);
    const a = await l.create(na(w, { actionType: "reattempt", payload: { date: "2026-12-24", slot: "morning", note: "n" } }));
    await l.update(a.id, { status: "failed", now: NOW });
    expect(await l.nextVersion(w.tenant, w.shipment, "reattempt")).toBe(2);
  });
});

describe("D1ActionLedger: concurrency is decided by D1", () => {
  it("10 parallel reattempt claims with DIFFERENT keys (same version) -> exactly one winner", async () => {
    const w = await world();
    const l = ledger();
    const res = await Promise.all(
      Array.from({ length: 10 }, () => code(l.create(na(w, { actionType: "reattempt", payload: { date: "2026-12-24", slot: "morning", note: "n" } })))),
    );
    expect(res.filter((r) => r === "OK")).toHaveLength(1);
    expect(res.filter((r) => r !== "OK").every((r) => r === "DUPLICATE_VERSION" || r === "ACTIVE_REATTEMPT_EXISTS")).toBe(true);
  });

  it("parallel claims at successive versions still serialize per shipment", async () => {
    const w = await world();
    const l = ledger();
    const res = await Promise.all(
      Array.from({ length: 6 }, (_, i) => code(l.create(na(w, { actionType: i % 2 ? "payment_mode" : "address_update", actionVersion: i + 1 })))),
    );
    expect(res.filter((r) => r === "OK")).toHaveLength(1);
    expect(res.filter((r) => r !== "OK").every((r) => r === "ACTION_IN_FLIGHT")).toBe(true);
  });

  it("separate ledger instances (separate isolates) racing on one shipment -> one winner", async () => {
    const w = await world();
    const res = await Promise.all(Array.from({ length: 5 }, (_, i) => code(ledger().create(na(w, { actionVersion: i + 1 })))));
    expect(res.filter((r) => r === "OK")).toHaveLength(1);
  });

  it("an active verified reattempt blocks a new-key duplicate until consumed", async () => {
    const w = await world();
    const l = ledger();
    const p = { date: "2026-12-24", slot: "morning", note: "n" };
    const a = await l.create(na(w, { actionType: "reattempt", payload: p }));
    await l.update(a.id, { status: "verified", now: NOW });
    expect(await code(l.create(na(w, { actionType: "reattempt", actionVersion: 2, payload: p })))).toBe("ACTIVE_REATTEMPT_EXISTS");
    expect(await l.consumeReattempts(w.tenant, w.shipment, NOW + 1)).toBe(1);
    expect(await l.consumeReattempts(w.tenant, w.shipment, NOW + 2)).toBe(0);
    expect(await code(l.create(na(w, { actionType: "reattempt", actionVersion: 2, payload: p })))).toBe("OK");
    expect((await l.get(a.id))?.status).toBe("verified"); // history unchanged
  });

  it("opt-out is never queued behind an in-flight action, and is recorded once", async () => {
    const w = await world();
    const l = ledger();
    await l.create(na(w));
    expect(await code(l.create(na(w, { actionType: "opt_out", payload: {} })))).toBe("OK");
    expect(await code(l.create(na(w, { actionType: "opt_out", actionVersion: 2, payload: {} })))).toBe("OPT_OUT_EXISTS");
  });
});

describe("D1ActionLedger: opt-out and RTO rules", () => {
  it("after a verified opt-out: every recovery action refused, whoever asks; localState reports it", async () => {
    const w = await world();
    const l = ledger();
    const o = await l.create(na(w, { actionType: "opt_out", payload: {} }));
    await l.update(o.id, { status: "verified", now: NOW });
    expect(await code(l.create(na(w, { actionType: "reattempt", payload: {} })))).toBe("OPTED_OUT");
    expect(await code(l.create(na(w, { actionType: "rto", createdBy: "system", payload: { reason: "r" } })))).toBe("OPTED_OUT");
    expect(await code(l.create(na(w, { actionType: "rto", createdBy: "operator", payload: { reason: "r" } })))).toBe("OPTED_OUT");
    expect(await l.optedOut(w.tenant, w.shipment)).toBe(true);
    expect((await l.localState(w.tenant, w.shipment)).verifiedOptOut).toBe(true);
  });

  it("after a verified RTO: every recovery action refused, opt-out still recordable", async () => {
    const w = await world();
    const l = ledger();
    const r = await l.create(na(w, { actionType: "rto", payload: { reason: "r" } }));
    await l.update(r.id, { status: "verified", now: NOW });
    expect(await code(l.create(na(w, { actionType: "address_update", createdBy: "operator" })))).toBe("RTO_TERMINAL");
    expect(await code(l.create(na(w, { actionType: "opt_out", payload: {} })))).toBe("OK");
    expect((await l.localState(w.tenant, w.shipment)).verifiedRto).toBe(true);
  });

  it("localState can exclude the caller's own claim", async () => {
    const w = await world();
    const l = ledger();
    const a = await l.create(na(w));
    expect((await l.localState(w.tenant, w.shipment)).inFlightActionId).toBe(a.id);
    expect((await l.localState(w.tenant, w.shipment, a.id)).inFlightActionId).toBeNull();
  });
});

describe("D1ActionLedger: metadata, finality, recovery", () => {
  it("appends sanitized attempt metadata and verification evidence; final statuses are final", async () => {
    const w = await world();
    const l = ledger();
    const a = await l.create(na(w));
    await l.update(a.id, { status: "in_flight", attempts: 1, appendAttempt: { n: 1, at: NOW, outcome: "uncertain", status: 500, code: "INTERNAL", latencyMs: 12 }, now: NOW });
    await l.update(a.id, { attempts: 2, appendAttempt: { n: 2, at: NOW + 1, outcome: "ok", status: 200, code: null, replayed: false }, now: NOW + 1 });
    const v = await l.update(a.id, {
      status: "verified",
      leaseUntil: null,
      verification: { verified: true, checkedFields: ["address"], mismatchedFields: [], observedStatus: "NDR", source: "fresh_read", at: NOW + 2 },
      now: NOW + 2,
    });
    expect(v.attemptsMeta.map((x) => x.n)).toEqual([1, 2]);
    expect(v.verification?.checkedFields).toEqual(["address"]);
    expect(v.leaseUntil).toBeNull();
    const raw = await env.DB.prepare("SELECT verified_at, attempts_json FROM shipment_actions WHERE id = ?").bind(a.id).first<{ verified_at: number; attempts_json: string }>();
    expect(raw!.verified_at).toBe(NOW + 2);
    expect(raw!.attempts_json).not.toContain("Sentinel");
    expect(await code(l.update(a.id, { status: "pending", now: NOW + 3 }))).toBe("ACTION_STATUS_FINAL");
  });

  it("findStale + claimStale: one winner among parallel recoverers; live leases are not stolen", async () => {
    const w = await world();
    const l = ledger();
    const a = await l.create(na(w, { leaseUntil: NOW + 1_000 }));
    expect(await l.claimStale(a.id, NOW + 500, NOW + 10_000)).toBeNull(); // lease still live
    expect((await l.findStale(NOW + 5_000, 50)).map((x) => x.id)).toContain(a.id);
    const claims = await Promise.all(Array.from({ length: 5 }, () => ledger().claimStale(a.id, NOW + 5_000, NOW + 125_000)));
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean)).toMatchObject({ status: "unknown", leaseUntil: NOW + 125_000 });
  });
});

describe("ActionExecutor on D1 (fake TMS)", () => {
  let clock: FakeClock;
  let tms: FakeTms;

  beforeEach(() => {
    clock = new FakeClock(NOW);
    tms = new FakeTms(clock);
  });

  it("verifies a reattempt, then blocks a duplicate booking locally (no TMS write)", async () => {
    const w = await world();
    tms.seed(w.awb);
    const exec = new ActionExecutor(tms, ledger(), clock);
    const req = { tenantId: w.tenant, shipmentId: w.shipment, awb: w.awb, caseId: w.kase, createdBy: "agent" as const };
    const r1 = await exec.execute({ ...req, actionType: "reattempt", payload: { date: "2026-12-24", slot: "afternoon", note: "n" } });
    expect(r1.outcome).toBe("verified");
    const writes = tms.requestLog.filter((x) => x.op.startsWith("write")).length;
    const r2 = await exec.execute({ ...req, actionType: "reattempt", payload: { date: "2026-12-26", slot: "morning", note: "n" } });
    expect(r2.outcome).not.toBe("verified");
    expect(tms.requestLog.filter((x) => x.op.startsWith("write")).length).toBe(writes);
    const row = await env.DB.prepare("SELECT status, verification_json FROM shipment_actions WHERE id = ?").bind(r1.actionId).first<{ status: string; verification_json: string }>();
    expect(row!.status).toBe("verified");
    expect(JSON.parse(row!.verification_json).verified).toBe(true);
  });

  it("lost response: the write is reconciled by a read and never sent twice; key is stable", async () => {
    const w = await world();
    tms.seed(w.awb);
    tms.injectWriteFault("timeout_after_apply");
    const exec = new ActionExecutor(tms, ledger(), clock);
    const r = await exec.execute({ tenantId: w.tenant, shipmentId: w.shipment, awb: w.awb, caseId: w.kase, createdBy: "agent", actionType: "rto", payload: { reason: "Customer says not ordered" } });
    expect(r).toMatchObject({ outcome: "verified", reconciled: true });
    expect(tms.appliedWrites).toHaveLength(1);
  });
});
