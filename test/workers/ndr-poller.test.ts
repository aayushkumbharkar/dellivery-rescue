/**
 * NDR ingestion + durable poller on local D1 with a fetch-level fake TMS.
 * Synthetic data only; deterministic faults; fake clock.
 */
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { FakeClock } from "../../src/domain/time/ist";
import { HttpTmsClient } from "../../src/tms/http-client";
import { InMemoryRateGate, stage2LimiterConfig, type RateGate } from "../../src/tms/rate-gate";
import { NdrIngestor } from "../../src/worker/ingest/ndr-ingestor";
import { DEFAULT_POLLER_CONFIG, NdrPoller, type PollerConfig, type RunReport } from "../../src/worker/ingest/ndr-poller";
import { FakeTmsHttp, syntheticNdr } from "../support/fake-tms-http";

const T0 = Date.parse("2026-12-24T09:00:00+05:30");
const uid = (p: string) => `${p}_${crypto.randomUUID().replaceAll("-", "")}`;
const openGate: RateGate = { acquire: async () => ({ waitMs: 0 }), pause: async () => undefined };

let clock: FakeClock;
beforeEach(() => {
  clock = new FakeClock(T0);
});

async function tenant(): Promise<string> {
  const id = uid("t");
  await env.DB.prepare("INSERT INTO tenants (id, kind, name, created_at) VALUES (?, 'production', 'T', ?)").bind(id, T0).run();
  return id;
}

const ingestor = () => new NdrIngestor(env.DB, { dataKeyB64: env.DATA_ENCRYPTION_KEY!, identityHmacKeyB64: env.IDENTITY_HMAC_KEY! });

function client(tms: FakeTmsHttp, over: Partial<ConstructorParameters<typeof HttpTmsClient>[0]> = {}) {
  return new HttpTmsClient({
    baseUrl: "https://tms.fake.invalid",
    apiKey: "sk_test_FAKE_poller",
    gate: openGate,
    priority: "background",
    fetch: tms.fetch,
    sleep: async () => undefined,
    now: clock.now.bind(clock),
    timeoutMs: 20,
    readMaxAttempts: 2,
    max429Retries: 0,
    ...over,
  });
}

const poller = (tms: FakeTmsHttp, owner?: string, c = client(tms)) => new NdrPoller(env.DB, c, ingestor(), clock, owner);

const cfg = (o: Partial<PollerConfig> = {}): PollerConfig => ({ ...DEFAULT_POLLER_CONFIG.ndr_open, maxPagesPerRun: 100, ...o });

/** Runs until the scan completes, advancing the clock past next_run_after between runs. */
async function scanToCompletion(p: NdrPoller, t: string, c: PollerConfig, maxRuns = 50): Promise<RunReport[]> {
  const reports: RunReport[] = [];
  for (let i = 0; i < maxRuns; i++) {
    const r = await p.run(t, c);
    reports.push(r);
    if (r.outcome === "completed") return reports;
    const cp = await p.checkpoint(t, c.feed);
    clock.advance(Math.max(1, (cp?.next_run_after ?? clock.now()) - clock.now()) + 1);
  }
  throw new Error(`scan did not complete: ${JSON.stringify(reports.map((r) => r.outcome))}`);
}

async function caseCount(t: string): Promise<number> {
  return (await env.DB.prepare("SELECT COUNT(*) AS n FROM ndr_cases WHERE tenant_id = ?").bind(t).first<{ n: number }>())!.n;
}

// Explicit per-test timeout for the five full 40/45-page scans (2,000+ NDRs each): ~1.8 s alone on
// WSL, 5-7 s on native Windows with other suites running, over the 5 s default. Nothing else uses it.
const FULL_SCAN_TIMEOUT_MS = 30_000;

describe("full open-feed scan", () => {
  it("ingests all 2,000 seeded-size NDRs over 40 pages, following next_page to null, with no duplicate cases", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(2000);
    const [r] = await scanToCompletion(poller(tms), t, cfg());
    expect(r!.outcome).toBe("completed");
    expect(r!.scan).toMatchObject({ pages: 40, processed: 2000, new: 2000, duplicates: 0, invalid: 0, total: 2000 });
    expect(tms.pagesServed("open")).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    expect(await caseCount(t)).toBe(2000);
    const cp = await poller(tms).checkpoint(t, "ndr_open");
    expect(cp).toMatchObject({ status: "idle", current_page: 1, lease_owner: null, consecutive_errors: 0 });
    expect(cp!.last_completed_scan_at).toBe(clock.now());
    expect(JSON.parse(cp!.last_scan_json!).pages).toBe(40);
  }, FULL_SCAN_TIMEOUT_MS);

  it("does not assume 40 pages: 2,230 NDRs -> 45 pages", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(2230);
    const [r] = await scanToCompletion(poller(tms), t, cfg());
    expect(r!.scan).toMatchObject({ pages: 45, new: 2230 });
    expect(await caseCount(t)).toBe(2230);
  }, FULL_SCAN_TIMEOUT_MS);

  it("a repeated scan creates no duplicates and spends no new rows", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(120);
    const p = poller(tms);
    await scanToCompletion(p, t, cfg({ scanIntervalMs: 1000 }));
    const reports = await scanToCompletion(p, t, cfg({ scanIntervalMs: 1000 }));
    expect(reports.at(-1)!.scan).toMatchObject({ new: 0, duplicates: 120 });
    expect(await caseCount(t)).toBe(120);
  });

  it("bounded runs: maxPagesPerRun spreads a scan across runs and resumes with a 1-page overlap", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(2000);
    const reports = await scanToCompletion(poller(tms), t, cfg({ maxPagesPerRun: 10, continueAfterMs: 60_000 }));
    expect(reports.map((r) => r.outcome)).toEqual(["progressed", "progressed", "progressed", "progressed", "completed"]);
    expect(reports.slice(0, 4).every((r) => r.pages === 10)).toBe(true);
    expect(await caseCount(t)).toBe(2000);
    expect(reports.at(-1)!.scan!.new).toBe(2000);
    expect(reports.at(-1)!.scan!.duplicates).toBe(4 * 50); // overlap pages re-read, deduped
  }, FULL_SCAN_TIMEOUT_MS);

  it("not due before next_run_after; a concurrent runner is refused by the lease", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(60);
    await scanToCompletion(poller(tms), t, cfg({ scanIntervalMs: 600_000 }));
    expect((await poller(tms).run(t, cfg())).outcome).toBe("not_due");
    clock.advance(600_001);
    const [a, b] = await Promise.all([poller(tms, "A").run(t, cfg()), poller(tms, "B").run(t, cfg())]);
    expect([a.outcome, b.outcome].sort()).toEqual(["completed", "leased"]);
  });
});

describe("rate budget during a full scan (real limiter, fake clock)", () => {
  it("2,000 NDRs at 20/min/key: background share only, rate wait measured, no window over budget", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(2000);
    const sleep = async (ms: number) => void clock.advance(ms);
    const gate = new InMemoryRateGate(stage2LimiterConfig(20), clock.now.bind(clock), sleep);
    const times: number[] = [];
    const fetchTimed: typeof fetch = async (i, init) => {
      times.push(clock.now());
      return tms.fetch(i, init);
    };
    const c = client(tms, { gate, fetch: fetchTimed, sleep });
    const [r] = await scanToCompletion(poller(tms, undefined, c), t, cfg());
    expect(r!.scan).toMatchObject({ pages: 40, new: 2000 });
    // Background may use at most limit - interactiveReserve = 15 per minute.
    let max = 0;
    for (let i = 0, j = 0; i < times.length; i++) {
      while (times[i]! - times[j]! >= 60_000) j++;
      max = Math.max(max, i - j + 1);
    }
    expect(max).toBeLessThanOrEqual(15);
    expect(r!.scan!.rateWaitMs).toBeGreaterThan(0);
    // 40 requests at 15/min -> the scan cannot finish faster than ~2 minutes of budget.
    expect(r!.scan!.durationMs).toBeGreaterThanOrEqual(120_000);
    expect(r!.scan!.durationMs).toBeLessThan(200_000);
  }, FULL_SCAN_TIMEOUT_MS);
});

describe("faults and recovery", () => {
  it("restart mid-scan: a runner dies holding the lease; after expiry the next runner resumes, not restarts", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(2000);
    const dying = client(tms);
    const realList = dying.listNdr.bind(dying);
    dying.listNdr = async (s, page, pp) => {
      if (page === 13) throw new Error("isolate evicted"); // simulated crash
      return realList(s, page, pp);
    };
    await expect(poller(tms, "dead", dying).run(t, cfg())).rejects.toThrow("isolate evicted");
    const cp = await poller(tms).checkpoint(t, "ndr_open");
    expect(cp).toMatchObject({ status: "scanning", current_page: 13, lease_owner: "dead", pages_fetched: 12 });
    expect(await caseCount(t)).toBe(600);
    expect((await poller(tms, "B").run(t, cfg())).outcome).toBe("leased");
    clock.advance(DEFAULT_POLLER_CONFIG.ndr_open.leaseMs + 1);
    const served = tms.served.length;
    const r = await poller(tms, "B").run(t, cfg());
    expect(r.outcome).toBe("completed");
    expect(tms.served[served]!.page).toBe(12); // overlap page, not page 1
    expect(await caseCount(t)).toBe(2000);
  }, FULL_SCAN_TIMEOUT_MS);

  it("a page 500 is retried by the client; persistent 500s stop the run and resume the SAME page after backoff", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(500);
    tms.inject("open", 3, { status: 500 }); // one 500 -> client retry succeeds
    tms.inject("open", 6, { status: 500 }, { status: 503 }); // exhausts readMaxAttempts=2
    const p = poller(tms);
    const r1 = await p.run(t, cfg());
    expect(r1).toMatchObject({ outcome: "error", nextPage: 6, pages: 5 });
    const cp = await p.checkpoint(t, "ndr_open");
    expect(cp).toMatchObject({ status: "error", current_page: 6, consecutive_errors: 1, retries: 2 });
    expect(cp!.last_error_code).toBe("INTERNAL");
    expect(cp!.next_run_after).toBe(clock.now() + DEFAULT_POLLER_CONFIG.ndr_open.errorBackoffBaseMs);
    expect((await p.run(t, cfg())).outcome).toBe("not_due");
    clock.advance(DEFAULT_POLLER_CONFIG.ndr_open.errorBackoffBaseMs + 1);
    const r2 = await p.run(t, cfg());
    expect(r2.outcome).toBe("completed");
    expect(r2.scan!.new).toBe(500);
    expect(await caseCount(t)).toBe(500);
  });

  it("429 on a page: Retry-After becomes next_run_after; the scan resumes there", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(300);
    tms.inject("open", 4, { status: 429, headers: { "Retry-After": "44" } });
    const p = poller(tms);
    const r1 = await p.run(t, cfg());
    expect(r1).toMatchObject({ outcome: "rate_limited", nextPage: 4, errorCode: "RATE_LIMITED" });
    const cp = await p.checkpoint(t, "ndr_open");
    expect(cp!.next_run_after).toBe(clock.now() + 44_000);
    expect(cp!.status).toBe("scanning");
    clock.advance(44_001);
    expect((await p.run(t, cfg())).outcome).toBe("completed");
    expect(await caseCount(t)).toBe(300);
  });

  it("timeouts and network errors on a page are handled like 5xx", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(150);
    tms.inject("open", 2, "timeout", "network");
    const p = poller(tms);
    expect(await p.run(t, cfg())).toMatchObject({ outcome: "error", errorCode: "NETWORK" });
    clock.advance(DEFAULT_POLLER_CONFIG.ndr_open.errorBackoffBaseMs + 1);
    expect((await p.run(t, cfg())).outcome).toBe("completed");
    expect(await caseCount(t)).toBe(150);
  });

  it("an invalid page envelope fails closed (no ingestion from it)", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(100);
    tms.inject("open", 1, { status: 200, body: { data: [], page: 1 } }, { status: 200, body: { data: [], page: 1 } });
    expect(await poller(tms).run(t, cfg())).toMatchObject({ outcome: "error", errorCode: "INVALID_RESPONSE" });
    expect(await caseCount(t)).toBe(0);
  });

  it("a TMS that repeats page content counts duplicates but creates no duplicate cases", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(150);
    tms.inject("open", 2, { status: 200, body: { data: tms.open.slice(0, 50), page: 2, per_page: 50, total: 150, next_page: 3 } });
    const [r] = await scanToCompletion(poller(tms), t, cfg());
    expect(r!.scan).toMatchObject({ pages: 3, new: 100, duplicates: 50 });
    expect(await caseCount(t)).toBe(100); // page 2's real items are caught by the next scan
  });

  it("a non-advancing next_page is refused (no infinite loop)", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(10);
    tms.inject("open", 1, { status: 200, body: { data: tms.open, page: 1, per_page: 50, total: 10, next_page: 1 } });
    expect(await poller(tms).run(t, cfg())).toMatchObject({ outcome: "error", errorCode: "NON_ADVANCING_PAGE" });
  });

  it("invalid records are counted, not ingested, and do not stop the scan; unknown reasons are quarantined, not dropped (R2)", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(60);
    tms.open[3] = { ...tms.open[3]!, reason_code: "SOMETHING_NEW" };
    (tms.open[7] as unknown as Record<string, unknown>).awb = undefined; // missing safety-critical field
    const [r] = await scanToCompletion(poller(tms), t, cfg());
    // Stage 3 (R2): the unknown-reason NDR is stored as an Ops item; only the record without an AWB is invalid.
    expect(r!.scan).toMatchObject({ new: 59, invalid: 1, processed: 60 });
    const q = await env.DB.prepare("SELECT id, reason_code, reason_code_raw, status, eligibility, eligibility_code FROM ndr_cases WHERE tenant_id = ? AND ndr_id = ?")
      .bind(t, tms.open[3]!.ndr_id)
      .first<Record<string, string>>();
    expect(q).toMatchObject({ reason_code: "UNKNOWN", reason_code_raw: "SOMETHING_NEW", status: "needs_ops_review", eligibility: "needs_ops_review", eligibility_code: "UNKNOWN_REASON_CODE" });
    const ev = await env.DB.prepare("SELECT event_type, detail_json FROM shipment_timeline WHERE tenant_id = ? AND case_id = ? ORDER BY id").bind(t, q!.id).all<{ event_type: string; detail_json: string }>();
    expect(ev.results.map((e) => e.event_type)).toEqual(["ndr_ingested", "escalated_to_ops"]);
    expect(JSON.parse(ev.results[1]!.detail_json)).toMatchObject({ code: "UNKNOWN_REASON_CODE" });
  });

  it("empty and malformed reason codes are quarantined with the original preserved (R2)", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(3);
    tms.open[0] = { ...tms.open[0]!, reason_code: "" };
    tms.open[1] = { ...tms.open[1]!, reason_code: "addr issue / call 9000012345" };
    const [r] = await scanToCompletion(poller(tms), t, cfg());
    expect(r!.scan).toMatchObject({ new: 3, invalid: 0, processed: 3 });
    const rows = await env.DB.prepare("SELECT ndr_id, reason_code, reason_code_raw, eligibility FROM ndr_cases WHERE tenant_id = ? ORDER BY ndr_id").bind(t).all<Record<string, string>>();
    expect(rows.results[0]).toMatchObject({ reason_code: "UNKNOWN", reason_code_raw: "", eligibility: "needs_ops_review" });
    expect(rows.results[1]).toMatchObject({ reason_code: "UNKNOWN", eligibility: "needs_ops_review" });
    expect(rows.results[1]!.reason_code_raw).toContain("addr issue");
    expect(rows.results[1]!.reason_code_raw).not.toContain("9000012345");
    expect(rows.results[2]).toMatchObject({ reason_code: tms.open[2]!.reason_code, reason_code_raw: null, eligibility: "unchecked" });
  });

  it("an NDR without a usable phone is stored for Ops (R3), never dropped", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(2);
    tms.open[0] = { ...tms.open[0]!, customer: { ...tms.open[0]!.customer, phone: "12345" } };
    const [r] = await scanToCompletion(poller(tms), t, cfg());
    expect(r!.scan).toMatchObject({ new: 2, invalid: 0 });
    const row = await env.DB.prepare(
      "SELECT c.status, c.eligibility, c.eligibility_code, s.customer_id FROM ndr_cases c JOIN shipments s ON s.tenant_id = c.tenant_id AND s.id = c.shipment_id WHERE c.tenant_id = ? AND c.ndr_id = ?",
    )
      .bind(t, tms.open[0]!.ndr_id)
      .first<Record<string, string | null>>();
    expect(row).toEqual({ status: "needs_ops_review", eligibility: "needs_ops_review", eligibility_code: "NO_CONTACT", customer_id: null });
  });
});

describe("non-snapshot pagination (documented residual)", () => {
  it("an NDR inserted mid-scan is caught by the next scan", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(500);
    tms.afterPage = (s, page) => {
      if (s === "open" && page === 5) tms.open.unshift(syntheticNdr(9_001));
    };
    const p = poller(tms);
    const [r1] = await scanToCompletion(p, t, cfg({ scanIntervalMs: 1000 }));
    expect(r1!.scan!.new).toBe(500); // the newcomer shifted page contents; it sits on page 1, already read
    tms.afterPage = undefined;
    await scanToCompletion(p, t, cfg({ scanIntervalMs: 1000 }));
    expect(await caseCount(t)).toBe(501);
  });

  it("an NDR removed mid-scan shifts items back; the skipped item is caught by the next scan", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(500);
    tms.afterPage = (s, page) => {
      if (s === "open" && page === 3) tms.close(tms.open[0]!.ndr_id);
    };
    const p = poller(tms);
    await scanToCompletion(p, t, cfg({ scanIntervalMs: 1000 }));
    expect(await caseCount(t)).toBe(499); // one item slid from page 4 into page 3, already read
    tms.afterPage = undefined;
    await scanToCompletion(p, t, cfg({ scanIntervalMs: 1000 }));
    expect(await caseCount(t)).toBe(500);
  });
});

describe("webhook / poller overlap and closed reconciliation", () => {
  it("the same NDR from a webhook and the poller (concurrently) yields ONE case and ONE timeline entry", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(50);
    const ing = ingestor();
    const [, r] = await Promise.all([ing.ingest(t, [tms.open[0]!, tms.open[1]!], "webhook", null, clock.now()), poller(tms).run(t, cfg())]);
    expect(r.outcome).toBe("completed");
    expect(await caseCount(t)).toBe(50);
    const tl = await env.DB.prepare("SELECT COUNT(*) AS n FROM shipment_timeline WHERE tenant_id = ? AND event_type = 'ndr_ingested'").bind(t).first<{ n: number }>();
    expect(tl!.n).toBe(50);
  });

  it("closed reconciliation marks cases closed at the TMS without inventing a rescue", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(100);
    await scanToCompletion(poller(tms), t, cfg());
    for (const n of tms.open.slice(0, 5).map((x) => x.ndr_id)) tms.close(n);
    const [r] = await scanToCompletion(poller(tms), t, { ...DEFAULT_POLLER_CONFIG.ndr_closed, maxPagesPerRun: 100 });
    expect(r!.outcome).toBe("completed");
    expect(r!.ingest.closedMarked).toBe(5);
    const rows = await env.DB.prepare("SELECT status, tms_status, outcome FROM ndr_cases WHERE tenant_id = ? AND tms_status = 'closed'").bind(t).all<{ status: string; tms_status: string; outcome: string | null }>();
    expect(rows.results).toHaveLength(5);
    expect(rows.results.every((x) => x.status === "open" && x.outcome === null)).toBe(true);
    expect(await caseCount(t)).toBe(100);
  });

  it("open and closed feeds have independent checkpoints", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(60, 60);
    await scanToCompletion(poller(tms), t, cfg());
    const closed = await poller(tms).checkpoint(t, "ndr_closed");
    expect(closed).toBeNull();
    await scanToCompletion(poller(tms), t, { ...DEFAULT_POLLER_CONFIG.ndr_closed, maxPagesPerRun: 100 });
    expect(await caseCount(t)).toBe(120);
  });
});

describe("ingestion privacy and lifecycle", () => {
  it("names, phones and addresses are stored only as ciphertext; contact identity is an HMAC", async () => {
    const t = await tenant();
    const n = syntheticNdr(77, { courier_remark: "Called +919812345678, Synthetic Person 77 at 77 Synthetic Lane" });
    await ingestor().ingest(t, [n], "poll", "open", clock.now());
    const dump = JSON.stringify([
      (await env.DB.prepare("SELECT * FROM customers WHERE tenant_id = ?").bind(t).all()).results,
      (await env.DB.prepare("SELECT * FROM customer_identifiers WHERE tenant_id = ?").bind(t).all()).results,
      (await env.DB.prepare("SELECT * FROM shipments WHERE tenant_id = ?").bind(t).all()).results,
      (await env.DB.prepare("SELECT * FROM ndr_cases WHERE tenant_id = ?").bind(t).all()).results,
      (await env.DB.prepare("SELECT * FROM shipment_timeline WHERE tenant_id = ?").bind(t).all()).results,
    ]);
    for (const s of ["Synthetic Person 77", "9812345678", n.customer.phone.slice(-10), "77 Synthetic Lane", "560001"]) expect(dump).not.toContain(s);
    const ident = await env.DB.prepare("SELECT identifier_hmac FROM customer_identifiers WHERE tenant_id = ?").bind(t).first<{ identifier_hmac: string }>();
    expect(ident!.identifier_hmac).toMatch(/^[0-9a-f]{64}$/);
  });

  it("the same contact across two shipments of one brand is one customer", async () => {
    const t = await tenant();
    const a = syntheticNdr(1);
    const b = syntheticNdr(4, { customer: a.customer, brand: a.brand });
    await ingestor().ingest(t, [a, b], "poll", "open", clock.now());
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM customers WHERE tenant_id = ?").bind(t).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it("a newer attempt consumes a reattempt verified before it, releasing the booking slot", async () => {
    const t = await tenant();
    const first = syntheticNdr(5);
    await ingestor().ingest(t, [first], "poll", "open", clock.now());
    const sh = await env.DB.prepare("SELECT id FROM shipments WHERE tenant_id = ? AND awb = ?").bind(t, first.awb).first<{ id: string }>();
    const kase = await env.DB.prepare("SELECT id FROM ndr_cases WHERE tenant_id = ?").bind(t).first<{ id: string }>();
    const verifiedAt = Date.parse("2026-12-24T11:00:00+05:30");
    await env.DB.prepare(
      `INSERT INTO shipment_actions (id, tenant_id, shipment_id, case_id, awb, action_type, action_version, idempotency_key, payload_hash, status, created_by, created_at, updated_at, verified_at)
       VALUES (?, ?, ?, ?, ?, 'reattempt', 1, ?, ?, 'verified', 'agent', ?, ?, ?)`,
    ).bind(uid("act"), t, sh!.id, kase!.id, first.awb, `dr1-${uid("k")}`, "a".repeat(64), verifiedAt, verifiedAt, verifiedAt).run();
    const second = syntheticNdr(5, { ndr_id: "ndr_syn_00005_b", attempt_no: 2, attempted_at: "2026-12-25T10:00:00+05:30" });
    const s = await ingestor().ingest(t, [second], "poll", "open", clock.now());
    expect(s).toMatchObject({ new: 1, reattemptsConsumed: 1 });
    const act = await env.DB.prepare("SELECT status, consumed_at FROM shipment_actions WHERE shipment_id = ?").bind(sh!.id).first<{ status: string; consumed_at: number }>();
    expect(act).toMatchObject({ status: "verified" });
    expect(act!.consumed_at).not.toBeNull();
  });

  it("the same shipment+attempt under a different ndr_id is not a second case (secondary safeguard)", async () => {
    const t = await tenant();
    const a = syntheticNdr(9);
    await ingestor().ingest(t, [a], "poll", "open", clock.now());
    const s = await ingestor().ingest(t, [{ ...a, ndr_id: "ndr_other_id" }], "webhook", null, clock.now());
    expect(s).toMatchObject({ new: 0, duplicates: 1 });
    expect(await caseCount(t)).toBe(1);
  });
});
