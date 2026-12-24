/**
 * Durable NDR poller. One checkpoint row per (tenant, feed) in D1 is the only
 * state; any isolate or cron run can pick a scan up where the last one stopped.
 *
 *  - Lease: a conditional UPDATE takes the checkpoint (one runner per feed);
 *    every checkpoint write is fenced on lease_owner, so a runner whose lease
 *    expired cannot overwrite a newer runner's progress.
 *  - Pagination: follows next_page until null (never assumes a page count).
 *    Each run fetches at most maxPagesPerRun pages, so a full scan of the open
 *    feed is spread over several runs and leaves rate budget for customers.
 *  - Order per page: ingest (one D1 batch) THEN advance the checkpoint. A crash
 *    between the two re-ingests that page next time; dedupe makes that a no-op.
 *  - Pagination is not snapshot-consistent (new NDRs shift later pages). Each
 *    resumed run re-reads `overlapPages` page(s) before its checkpoint, and full
 *    scans recur; see docs/ndr-polling.md for the residual limitation.
 *  - Errors: 429 -> next_run_after = Retry-After; 5xx/timeout/invalid page ->
 *    exponential backoff; the scan resumes at the same page, never restarts.
 *  - All requests use the client it is given (background priority in the
 *    Worker), so every page and retry spends the shared per-key budget.
 */
import type { Clock } from "../../domain/time/ist";
import type { TmsClient } from "../../tms/port";
import { emptyIngestStats, type IngestStats, type NdrIngestor } from "./ndr-ingestor";

export type Feed = "ndr_open" | "ndr_closed";

export interface PollerConfig {
  feed: Feed;
  /** Pages per run (bounded so polling cannot monopolize the key's budget). */
  maxPagesPerRun: number;
  /** Delay after a COMPLETED scan before the next scan starts. */
  scanIntervalMs: number;
  /** Delay between runs while a scan is in progress. 0 = next cron. */
  continueAfterMs: number;
  leaseMs: number;
  errorBackoffBaseMs: number;
  errorBackoffCapMs: number;
  overlapPages: number;
  perPage: number;
}

export const DEFAULT_POLLER_CONFIG: Record<Feed, PollerConfig> = {
  // Open feed: drives customer outreach. 2,000 NDRs = 40 pages = ~3 min of the
  // background share at 20/min; spread over runs of 10 pages.
  ndr_open: { feed: "ndr_open", maxPagesPerRun: 10, scanIntervalMs: 15 * 60_000, continueAfterMs: 0, leaseMs: 5 * 60_000, errorBackoffBaseMs: 30_000, errorBackoffCapMs: 15 * 60_000, overlapPages: 1, perPage: 50 },
  // Closed feed: lower-priority reconciliation (a closed NDR is not a rescue).
  ndr_closed: { feed: "ndr_closed", maxPagesPerRun: 5, scanIntervalMs: 60 * 60_000, continueAfterMs: 5 * 60_000, leaseMs: 5 * 60_000, errorBackoffBaseMs: 60_000, errorBackoffCapMs: 60 * 60_000, overlapPages: 1, perPage: 50 },
};

export interface Checkpoint {
  tenant_id: string;
  feed: Feed;
  status: "idle" | "scanning" | "error";
  current_page: number;
  scan_started_at: number | null;
  last_success_at: number | null;
  last_completed_scan_at: number | null;
  next_run_after: number | null;
  lease_owner: string | null;
  lease_until: number | null;
  consecutive_errors: number;
  last_error_code: string | null;
  pages_fetched: number;
  records_processed: number;
  records_new: number;
  duplicates: number;
  invalid_records: number;
  retries: number;
  rate_wait_ms: number;
  last_total: number | null;
  last_scan_json: string | null;
  updated_at: number;
}

export interface ScanSummary {
  startedAt: number;
  completedAt: number;
  durationMs: number;
  pages: number;
  processed: number;
  new: number;
  duplicates: number;
  invalid: number;
  retries: number;
  rateWaitMs: number;
  total: number | null;
}

export interface RunReport {
  outcome: "not_due" | "leased" | "progressed" | "completed" | "rate_limited" | "error" | "lease_lost";
  pages: number;
  ingest: IngestStats;
  nextPage: number;
  errorCode?: string;
  scan?: ScanSummary;
}

export interface MetricsSource {
  readonly metrics: { retries: number; rateWaitMs: number };
}

export class NdrPoller {
  constructor(
    private readonly db: D1Database,
    private readonly client: TmsClient & MetricsSource,
    private readonly ingestor: NdrIngestor,
    private readonly clock: Clock,
    private readonly owner: string = `poller_${crypto.randomUUID()}`,
  ) {}

  async checkpoint(tenantId: string, feed: Feed): Promise<Checkpoint | null> {
    return this.db.prepare("SELECT * FROM polling_checkpoints WHERE tenant_id = ? AND feed = ?").bind(tenantId, feed).first<Checkpoint>();
  }

  async run(tenantId: string, cfg: PollerConfig): Promise<RunReport> {
    const now = this.clock.now();
    await this.db
      .prepare("INSERT OR IGNORE INTO polling_checkpoints (tenant_id, feed, status, current_page, updated_at) VALUES (?, ?, 'idle', 1, ?)")
      .bind(tenantId, cfg.feed, now)
      .run();
    const ingest = emptyIngestStats();

    // Take the lease atomically (expired or free, and due).
    const cp = await this.db
      .prepare(
        `UPDATE polling_checkpoints SET lease_owner = ?, lease_until = ?, updated_at = ?
         WHERE tenant_id = ? AND feed = ? AND (lease_until IS NULL OR lease_until < ?) AND (next_run_after IS NULL OR next_run_after <= ?)
         RETURNING *`,
      )
      .bind(this.owner, now + cfg.leaseMs, now, tenantId, cfg.feed, now, now)
      .first<Checkpoint>();
    if (!cp) {
      const cur = await this.checkpoint(tenantId, cfg.feed);
      const leased = !!cur?.lease_until && cur.lease_until >= now;
      return { outcome: leased ? "leased" : "not_due", pages: 0, ingest, nextPage: cur?.current_page ?? 1 };
    }

    let page = cp.current_page;
    let scanStartedAt = cp.scan_started_at;
    if (cp.status === "idle") {
      page = 1;
      scanStartedAt = now;
      const ok = await this.fenced(
        `UPDATE polling_checkpoints SET status = 'scanning', current_page = 1, scan_started_at = ?, pages_fetched = 0, records_processed = 0,
           records_new = 0, duplicates = 0, invalid_records = 0, retries = 0, rate_wait_ms = 0, updated_at = ?`,
        [now, now],
        tenantId,
        cfg.feed,
      );
      if (!ok) return { outcome: "lease_lost", pages: 0, ingest, nextPage: page };
    } else {
      // Resuming an interrupted scan: re-read the overlap before the checkpoint.
      page = Math.max(1, page - cfg.overlapPages);
    }

    const status = cfg.feed === "ndr_open" ? "open" : "closed";
    let pages = 0;
    for (;;) {
      if (pages >= cfg.maxPagesPerRun) {
        await this.fenced("UPDATE polling_checkpoints SET next_run_after = ?, lease_owner = NULL, lease_until = NULL, updated_at = ?", [this.clock.now() + cfg.continueAfterMs, this.clock.now()], tenantId, cfg.feed);
        return { outcome: "progressed", pages, ingest, nextPage: page };
      }
      const before = { retries: this.client.metrics.retries, wait: this.client.metrics.rateWaitMs };
      const r = await this.client.listNdr(status, page, cfg.perPage);
      const retries = this.client.metrics.retries - before.retries;
      const waitMs = this.client.metrics.rateWaitMs - before.wait;
      const t = this.clock.now();

      if (r.kind !== "ok") {
        const code = r.kind === "rate_limited" ? "RATE_LIMITED" : r.kind === "error" ? (r.code ?? `HTTP_${r.status}`) : r.kind === "rejected" ? `HTTP_${r.status}` : r.kind.toUpperCase();
        if (r.kind === "rate_limited") {
          await this.fenced(
            `UPDATE polling_checkpoints SET last_error_code = ?, next_run_after = ?, retries = retries + ?, rate_wait_ms = rate_wait_ms + ?,
               lease_owner = NULL, lease_until = NULL, updated_at = ?`,
            [code, t + r.retryAfterSeconds * 1000, retries, waitMs, t],
            tenantId,
            cfg.feed,
          );
          return { outcome: "rate_limited", pages, ingest, nextPage: page, errorCode: code };
        }
        const errors = cp.consecutive_errors + 1;
        const backoff = Math.min(cfg.errorBackoffCapMs, cfg.errorBackoffBaseMs * 2 ** (errors - 1));
        await this.fenced(
          `UPDATE polling_checkpoints SET status = 'error', current_page = ?, consecutive_errors = consecutive_errors + 1, last_error_code = ?,
             next_run_after = ?, retries = retries + ?, rate_wait_ms = rate_wait_ms + ?, lease_owner = NULL, lease_until = NULL, updated_at = ?`,
          [page, code, t + backoff, retries, waitMs, t],
          tenantId,
          cfg.feed,
        );
        return { outcome: "error", pages, ingest, nextPage: page, errorCode: code };
      }

      const s = await this.ingestor.ingest(tenantId, r.value.data, "poll", status, t);
      const invalid = s.invalid + r.value.invalidRecords;
      for (const k of Object.keys(ingest) as (keyof IngestStats)[]) ingest[k] += s[k];
      ingest.invalid += r.value.invalidRecords;
      ingest.processed += r.value.invalidRecords;
      pages++;
      const next = r.value.next_page;
      const counters = `pages_fetched = pages_fetched + 1, records_processed = records_processed + ?, records_new = records_new + ?, duplicates = duplicates + ?,
        invalid_records = invalid_records + ?, retries = retries + ?, rate_wait_ms = rate_wait_ms + ?, last_total = ?, last_success_at = ?,
        consecutive_errors = 0, last_error_code = NULL`;
      const cargs = [s.processed + r.value.invalidRecords, s.new, s.duplicates, invalid, retries, waitMs, r.value.total, t];

      if (next === null) {
        const row = await this.db
          .prepare(`UPDATE polling_checkpoints SET ${counters}, updated_at = ? WHERE tenant_id = ? AND feed = ? AND lease_owner = ? RETURNING *`)
          .bind(...cargs, t, tenantId, cfg.feed, this.owner)
          .first<Checkpoint>();
        if (!row) return { outcome: "lease_lost", pages, ingest, nextPage: page };
        const scan: ScanSummary = {
          startedAt: scanStartedAt ?? t,
          completedAt: t,
          durationMs: t - (scanStartedAt ?? t),
          pages: row.pages_fetched,
          processed: row.records_processed,
          new: row.records_new,
          duplicates: row.duplicates,
          invalid: row.invalid_records,
          retries: row.retries,
          rateWaitMs: row.rate_wait_ms,
          total: row.last_total,
        };
        await this.fenced(
          `UPDATE polling_checkpoints SET status = 'idle', current_page = 1, last_completed_scan_at = ?, last_scan_json = ?, next_run_after = ?,
             lease_owner = NULL, lease_until = NULL, updated_at = ?`,
          [t, JSON.stringify(scan), t + cfg.scanIntervalMs, t],
          tenantId,
          cfg.feed,
        );
        return { outcome: "completed", pages, ingest, nextPage: 1, scan };
      }
      if (next <= page) {
        // A TMS bug could loop forever; fail closed and back off.
        await this.fenced(
          "UPDATE polling_checkpoints SET status = 'error', last_error_code = 'NON_ADVANCING_PAGE', next_run_after = ?, lease_owner = NULL, lease_until = NULL, updated_at = ?",
          [t + cfg.errorBackoffBaseMs, t],
          tenantId,
          cfg.feed,
        );
        return { outcome: "error", pages, ingest, nextPage: page, errorCode: "NON_ADVANCING_PAGE" };
      }
      const ok = await this.fenced(`UPDATE polling_checkpoints SET ${counters}, status = 'scanning', current_page = ?, lease_until = ?, updated_at = ?`, [...cargs, next, t + cfg.leaseMs, t], tenantId, cfg.feed);
      if (!ok) return { outcome: "lease_lost", pages, ingest, nextPage: page };
      page = next;
    }
  }

  /** Checkpoint write that only succeeds while this runner still holds the lease. */
  private async fenced(setSql: string, args: unknown[], tenantId: string, feed: Feed): Promise<boolean> {
    const r = await this.db
      .prepare(`${setSql} WHERE tenant_id = ? AND feed = ? AND lease_owner = ?`)
      .bind(...args, tenantId, feed, this.owner)
      .run();
    return (r.meta.changes ?? 0) > 0;
  }
}
