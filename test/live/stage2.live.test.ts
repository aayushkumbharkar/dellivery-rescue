/**
 * Stage 2 LIVE sandbox verification (opt-in: npm run test:live).
 *
 * Rules enforced here:
 *  - one isolated tenant (from .dev.vars.stage2), key never printed;
 *  - writes ONLY on synthetic NDRs created by this run (AWB asserted before every write);
 *  - seeded shipments are only read, never written;
 *  - every request goes through the key's TmsKeyGate DO at 20/min;
 *  - evidence is counts/codes/timings only (no names, phones, addresses, key).
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ActionExecutor, type ExecuteRequest } from "../../src/domain/ledger/executor";
import { IdempotencyConflictError } from "../../src/domain/ledger/idempotency";
import { systemClock } from "../../src/domain/time/ist";
import type { TmsNdrEvent } from "../../src/shared/contracts/tms";
import { HttpTmsClient } from "../../src/tms/http-client";
import { D1ActionLedger } from "../../src/worker/db/d1-action-ledger";
import { NdrIngestor, shipmentIdFor } from "../../src/worker/ingest/ndr-ingestor";
import { DEFAULT_POLLER_CONFIG, NdrPoller, type Feed } from "../../src/worker/ingest/ndr-poller";
import { DurableRateGate, keyGateStub } from "../../src/worker/tms/durable-rate-gate";

declare module "vitest" {
  interface TaskMeta {
    evidence?: unknown;
  }
}

const KEY = env.LIVE_TMS_API_KEY;
const BASE = env.LIVE_TMS_BASE_URL;
const LOCAL_TENANT = `live_${env.LIVE_TMS_TENANT_ID}`;
const evidence: Record<string, unknown> = {};
const requests: { method: string; route: string; status: number }[] = [];
const created = new Set<string>();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Route shape only (AWBs replaced), for the request log. */
function routeOf(u: string): string {
  const p = new URL(u);
  return p.pathname.replace(/\/v1\/shipments\/[^/]+/, "/v1/shipments/{awb}").replace(/\/v1\/pincodes\/[^/]+/, "/v1/pincodes/{p}") + (p.searchParams.has("awb") ? "?awb" : p.searchParams.has("status") ? `?status=${p.searchParams.get("status")}` : "");
}

function countingFetch(drop?: (method: string, url: string) => boolean): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const res = await fetch(input, init);
    requests.push({ method, route: routeOf(url), status: res.status });
    if (drop?.(method, url)) {
      await res.arrayBuffer(); // the TMS processed it; we "lose" the response
      throw new DOMException("simulated lost response", "TimeoutError");
    }
    return res;
  };
}

async function gate() {
  const { stub, fingerprint } = await keyGateStub(env.TMS_KEY_GATE, env.IDENTITY_HMAC_KEY!, KEY);
  return { gate: new DurableRateGate(stub), stub, fingerprint };
}

async function client(priority: "interactive" | "background", f: typeof fetch = countingFetch()) {
  return new HttpTmsClient({ baseUrl: BASE, apiKey: KEY, gate: (await gate()).gate, priority, fetch: f, timeoutMs: 15_000 });
}

const ingestor = () => new NdrIngestor(env.DB, { dataKeyB64: env.DATA_ENCRYPTION_KEY!, identityHmacKeyB64: env.IDENTITY_HMAC_KEY! });
const ledger = () => new D1ActionLedger(env.DB, env.DATA_ENCRYPTION_KEY!);
const posts = () => requests.filter((r) => r.method === "POST" && r.route.startsWith("/v1/shipments/")).length;

function assertSynthetic(awb: string): void {
  // Sandbox-created NDRs observed live carry DLVS/NDRS prefixes AND were created by this run.
  expect(/^(DLVS|NDRS)/.test(awb), "AWB prefix is synthetic").toBe(true);
  expect(created.has(awb), "AWB was created by this run").toBe(true);
}

async function newSynthetic(label: string): Promise<{ ndr: TmsNdrEvent; req: Omit<ExecuteRequest, "actionType" | "payload"> }> {
  const c = await client("interactive");
  const r = await c.createSandboxNdr({ reason_code: "CUSTOMER_NOT_REACHABLE", language: "en", customer_name: `Stage2 Synthetic ${label}` });
  expect(r.kind, `sandbox NDR ${label}`).toBe("ok");
  if (r.kind !== "ok") throw new Error("sandbox NDR not created");
  created.add(r.value.awb);
  await ingestor().ingest(LOCAL_TENANT, [r.value], "lookup", "open", Date.now());
  const shipmentId = await shipmentIdFor(LOCAL_TENANT, r.value.awb);
  const kase = await env.DB.prepare("SELECT id FROM ndr_cases WHERE tenant_id = ? AND ndr_id = ?").bind(LOCAL_TENANT, r.value.ndr_id).first<{ id: string }>();
  return { ndr: r.value, req: { tenantId: LOCAL_TENANT, shipmentId, awb: r.value.awb, caseId: kase!.id, createdBy: "agent" } };
}

async function executor(f?: typeof fetch) {
  return new ActionExecutor(await client("interactive", f), ledger(), systemClock);
}

const ist = (offsetDays: number) => {
  const d = new Date(Date.now() + 5.5 * 3_600_000 + offsetDays * 86_400_000);
  return d.toISOString().slice(0, 10);
};

describe.sequential("Stage 2 live sandbox", () => {
  it("setup: local tenant row", async () => {
    await env.DB.prepare("INSERT OR IGNORE INTO tenants (id, kind, name, created_at) VALUES (?, 'production', 'Stage 2 live sandbox', ?)").bind(LOCAL_TENANT, Date.now()).run();
  });

  it("auth: a wrong key is rejected (401) and never retried", async () => {
    const badKey = "sk_invalid_stage2_probe_key";
    const { stub } = await keyGateStub(env.TMS_KEY_GATE, env.IDENTITY_HMAC_KEY!, badKey);
    const bad = new HttpTmsClient({ baseUrl: BASE, apiKey: badKey, gate: new DurableRateGate(stub), fetch: countingFetch() });
    const r = await bad.lookupNdr("DLVS_NONE");
    expect(r).toMatchObject({ kind: "rejected", status: 401, code: "UNAUTHORIZED" });
    expect(r.diag?.attempts).toBe(1);
    evidence.auth = { wrongKey: { status: 401, code: "UNAUTHORIZED", attempts: 1 } };
  });

  for (const feed of ["ndr_open", "ndr_closed"] as Feed[]) {
    it(`full ${feed} scan into local D1 through the real poller (all pages, no duplicates)`, async () => {
      const c = await client("background");
      const p = new NdrPoller(env.DB, c, ingestor(), systemClock);
      const cfg = { ...DEFAULT_POLLER_CONFIG[feed], maxPagesPerRun: 200 };
      const runs: string[] = [];
      let scan: unknown = null;
      for (let i = 0; i < 12 && !scan; i++) {
        const r = await p.run(LOCAL_TENANT, cfg);
        runs.push(r.outcome);
        if (r.outcome === "completed") scan = r.scan;
        else {
          const cp = await p.checkpoint(LOCAL_TENANT, feed);
          await sleep(Math.max(1_000, (cp?.next_run_after ?? Date.now()) - Date.now() + 500));
        }
      }
      expect(scan, `scan completed (runs: ${runs.join(",")})`).not.toBeNull();
      const s = scan as { pages: number; processed: number; new: number; duplicates: number; invalid: number; total: number | null; durationMs: number; retries: number; rateWaitMs: number };
      const cases = await env.DB.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT ndr_id) AS d FROM ndr_cases WHERE tenant_id = ? AND (tms_status = ? OR ? = 'open')")
        .bind(LOCAL_TENANT, feed === "ndr_open" ? "open" : "closed", feed === "ndr_open" ? "open" : "closed")
        .first<{ n: number; d: number }>();
      expect(cases!.n).toBe(cases!.d);
      if (feed === "ndr_open") {
        expect(s.total).toBeGreaterThan(0);
        expect(s.new + s.duplicates + s.invalid).toBe(s.processed);
        expect(s.pages).toBe(Math.ceil((s.total ?? 0) / 50) || 1);
      }
      evidence[feed] = { runs, ...s, clientMetrics: c.metrics.snapshot() };
    });
  }

  it("reads: lookup, shipment and pincode on a seeded AWB (read-only)", async () => {
    const seeded = await env.DB.prepare("SELECT s.awb FROM shipments s JOIN ndr_cases c ON c.shipment_id = s.id WHERE s.tenant_id = ? AND c.source = 'poll' LIMIT 1").bind(LOCAL_TENANT).first<{ awb: string }>();
    expect(seeded).not.toBeNull();
    const c = await client("interactive");
    const look = await c.lookupNdr(seeded!.awb);
    expect(look.kind).toBe("ok");
    const sh = await c.getShipment(seeded!.awb);
    expect(sh.kind).toBe("ok");
    const pin = sh.kind === "ok" ? sh.value.address.pincode : "560001";
    const pc = await c.getPincode(pin);
    expect(pc.kind).toBe("ok");
    const unknown = await c.lookupNdr("DLVS_DOES_NOT_EXIST_STAGE2");
    const missing = await c.getShipment("DLVS_DOES_NOT_EXIST_STAGE2");
    evidence.reads = {
      lookup: look.kind === "ok" ? { found: look.value !== null, status: look.value?.status ?? null } : look.kind,
      shipment: sh.kind === "ok" ? { status: sh.value.status, opted_out: sh.value.opted_out, timelineEvents: sh.value.timeline.length } : sh.kind,
      pincode: pc.kind === "ok" ? { valid: pc.value.valid, serviceable: pc.value.serviceable } : pc.kind,
      unknownLookup: unknown.kind === "ok" ? (unknown.value === null ? "empty" : "found") : unknown.kind,
      unknownShipment: missing.kind,
    };
  });

  it("reattempt: verified; same-key replay is a TMS replay; conflicting payload refused locally; duplicate booking blocked locally", async () => {
    const { ndr, req } = await newSynthetic("A");
    assertSynthetic(ndr.awb);
    const exec = await executor();
    const payload = { date: ist(1), slot: "afternoon", note: "Stage 2 live test (synthetic)" };
    const r = await exec.execute({ ...req, actionType: "reattempt", payload });
    expect(r.outcome).toBe("verified");
    const rec = (await ledger().get(r.actionId!))!;
    expect(rec.verification?.verified).toBe(true);

    // Idempotency replay (harness probe, same key + same payload).
    assertSynthetic(ndr.awb);
    const c = await client("interactive");
    const replay = await c.write("reattempt", ndr.awb, rec.payload, rec.idempotencyKey);
    expect(replay.kind).toBe("ok");
    const replayed = replay.kind === "ok" ? replay.replayed : null;

    // Conflicting payload under the same key: refused BEFORE any TMS call.
    const before = requests.length;
    await expect(ledger().assertBinding(LOCAL_TENANT, rec.idempotencyKey, "f".repeat(64))).rejects.toBeInstanceOf(IdempotencyConflictError);
    expect(requests.length).toBe(before);

    // Duplicate booking with a new date: blocked locally, no write sent.
    const postsBefore = posts();
    const dup = await exec.execute({ ...req, actionType: "reattempt", payload: { ...payload, date: ist(2) } });
    expect(dup.outcome).not.toBe("verified");
    expect(posts()).toBe(postsBefore);
    evidence.reattempt = { outcome: r.outcome, attempts: rec.attempts, sameKeyReplay: { status: "ok", idempotentReplayHeader: replayed }, conflictingPayload: "refused_locally_before_tms", duplicateBooking: { outcome: dup.outcome, code: dup.code ?? null, tmsWritesSent: 0 } };
  });

  it("address update: serviceability checked, written, verified on a fresh read", async () => {
    const { ndr, req } = await newSynthetic("B");
    const c = await client("interactive");
    const pc = await c.getPincode(ndr.address.pincode);
    expect(pc.kind === "ok" && pc.value.serviceable).toBe(true);
    assertSynthetic(ndr.awb);
    const r = await (await executor()).execute({ ...req, actionType: "address_update", payload: { line1: "Flat 12, Stage Two Residency", landmark: "Near Synthetic Park", city: ndr.address.city, pincode: ndr.address.pincode } });
    expect(r.outcome).toBe("verified");
    evidence.address = { outcome: r.outcome, pincodeServiceable: true };
  });

  it("prepaid: verified, payment_link is the TMS value", async () => {
    const { ndr, req } = await newSynthetic("C");
    assertSynthetic(ndr.awb);
    const r = await (await executor()).execute({ ...req, actionType: "payment_mode", payload: { mode: "prepaid" } });
    expect(r.outcome).toBe("verified");
    expect(typeof r.paymentLink).toBe("string");
    const sh = await (await client("interactive")).getShipment(ndr.awb);
    expect(sh.kind === "ok" && sh.value.payment_link).toBe(r.paymentLink);
    evidence.prepaid = { outcome: r.outcome, paymentLinkPresent: true, matchesShipmentRead: true };
  });

  it("RTO: verified; later recovery actions blocked locally (no write)", async () => {
    const { ndr, req } = await newSynthetic("D");
    assertSynthetic(ndr.awb);
    const exec = await executor();
    const r = await exec.execute({ ...req, actionType: "rto", payload: { reason: "Stage 2 live test (synthetic)" } });
    expect(r.outcome).toBe("verified");
    const p0 = posts();
    const after = await exec.execute({ ...req, actionType: "reattempt", payload: { date: ist(1), slot: "morning", note: "should be blocked" } });
    expect(after.outcome).toBe("blocked");
    expect(posts()).toBe(p0);
    evidence.rto = { outcome: r.outcome, reattemptAfterRto: { outcome: after.outcome, code: after.code ?? null, tmsWritesSent: 0 } };
  });

  it("opt-out: verified; customer recovery blocked locally; reads/reconciliation still work", async () => {
    const { ndr, req } = await newSynthetic("E");
    assertSynthetic(ndr.awb);
    const exec = await executor();
    const r = await exec.execute({ ...req, actionType: "opt_out", payload: {} });
    expect(r.outcome).toBe("verified");
    const p0 = posts();
    const blocked = await exec.execute({ ...req, actionType: "reattempt", payload: { date: ist(1), slot: "morning", note: "should be blocked" } });
    expect(blocked.outcome).toBe("blocked");
    expect(posts()).toBe(p0);
    const sh = await (await client("interactive")).getShipment(ndr.awb);
    expect(sh.kind === "ok" && sh.value.opted_out).toBe(true);
    const look = await (await client("interactive")).lookupNdr(ndr.awb);
    expect(look.kind).toBe("ok");
    evidence.optOut = { outcome: r.outcome, customerReattemptAfter: { outcome: blocked.outcome, code: blocked.code ?? null, tmsWritesSent: 0 }, shipmentReadAfter: "ok", lookupAfter: look.kind };
  });

  it("lost response: the write is applied, its response dropped; reconciled by a read, sent once", async () => {
    const { ndr, req } = await newSynthetic("F");
    assertSynthetic(ndr.awb);
    let dropped = 0;
    const f = countingFetch((m, u) => m === "POST" && u.endsWith("/reattempt") && dropped++ === 0);
    const p0 = posts();
    const r = await (await executor(f)).execute({ ...req, actionType: "reattempt", payload: { date: ist(2), slot: "evening", note: "Stage 2 lost-response simulation" } });
    expect(r).toMatchObject({ outcome: "verified", reconciled: true });
    expect(posts() - p0).toBe(1);
    evidence.lostResponse = { outcome: r.outcome, reconciled: r.reconciled, writesSent: posts() - p0 };
  });

  it("Sunday: the policy blocks it locally; one harness probe observes server-side enforcement", async () => {
    // Find the Sunday inside today..today+3 (IST), if any.
    const sunday = [0, 1, 2, 3].map(ist).find((d) => new Date(`${d}T00:00:00Z`).getUTCDay() === 0);
    if (!sunday) {
      evidence.sunday = "no Sunday inside today..today+3 (IST) on this run";
      return;
    }
    const { ndr, req } = await newSynthetic("G");
    const exec = await executor();
    const p0 = posts();
    const local = await exec.execute({ ...req, actionType: "reattempt", payload: { date: sunday, slot: "morning", note: "Sunday must be refused locally" } });
    expect(local.outcome).not.toBe("verified");
    expect(posts()).toBe(p0);
    // One direct observation on the synthetic record (not repeated).
    assertSynthetic(ndr.awb);
    const probe = await (await client("interactive")).write("reattempt", ndr.awb, { date: sunday, slot: "morning", note: "Stage 2 Sunday probe (synthetic)" }, `dr1-live-sunday-${crypto.randomUUID()}`);
    evidence.sunday = {
      date: sunday,
      localPolicy: { outcome: local.outcome, code: local.code ?? null, tmsWritesSent: 0 },
      serverProbe: probe.kind === "ok" ? { kind: "ok", status: probe.response.status } : probe.kind === "rejected" ? { kind: "rejected", status: probe.status, code: probe.code } : { kind: probe.kind },
    };
  });

  it("evidence: rate gate stats and request summary", async (ctx) => {
    const { stub } = await gate();
    const stats = await stub.getStats();
    const byStatus: Record<string, number> = {};
    for (const r of requests) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
    evidence.requests = { total: requests.length, byStatus, posts: posts() };
    evidence.keyGate = stats;
    evidence.syntheticAwbsCreated = created.size;
    // A durable ledger: every action row is in D1.
    const actions = await env.DB.prepare("SELECT action_type, status, COUNT(*) AS n FROM shipment_actions WHERE tenant_id = ? GROUP BY action_type, status").bind(LOCAL_TENANT).all();
    evidence.ledger = actions.results;
    ctx.task.meta.evidence = evidence;
    console.log(`STAGE2_LIVE_EVIDENCE ${JSON.stringify(evidence)}`);
    expect(JSON.stringify(evidence)).not.toContain(KEY);
  });
});
