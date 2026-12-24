# NDR polling and ingestion (Stage 2)

Code: `src/worker/ingest/ndr-poller.ts`, `src/worker/ingest/ndr-ingestor.ts`, `src/worker/jobs/scheduled.ts`.
Tests: `test/workers/ndr-poller.test.ts`, `test/workers/webhooks-and-cron.test.ts`.

## Feeds

| Feed | Purpose | Max pages per run | Rescan after completion | Priority |
|---|---|---|---|---|
| `ndr_open` | New failed deliveries: drives outreach | 10 | 15 min | background |
| `ndr_closed` | Reconciliation: marks cases closed at the TMS | 5 | 60 min | background |

Cron runs every 5 minutes:
1. stale-action recovery;
2. one bounded open-feed run;
3. one bounded closed-feed run.

All values are in `DEFAULT_POLLER_CONFIG`. A **closed NDR is not a rescue**: it sets `ndr_cases.tms_status = 'closed'` and leaves `outcome` NULL. A reattempt being accepted does not mean the shipment was delivered.

## Checkpoint (`polling_checkpoints`, one row per tenant + feed)

| Field | Meaning |
|---|---|
| `status` | `idle` (between scans), `scanning`, or `error` (resume after backoff) |
| `current_page` | next page to fetch |
| `scan_started_at`, `last_success_at`, `last_completed_scan_at` | scan timing; last durable page; last time `next_page = null` was reached |
| `next_run_after` | not due before this time (rescan interval, Retry-After, or error backoff) |
| `lease_owner`, `lease_until` | one runner per feed; every write is fenced on `lease_owner` |
| `consecutive_errors`, `last_error_code` | error state; backoff is `base × 2^(n−1)`, capped |
| `pages_fetched`, `records_processed`, `records_new`, `duplicates`, `invalid_records`, `retries`, `rate_wait_ms`, `last_total` | counters for the current scan |
| `last_scan_json` | summary of the last completed scan: duration, pages, counts, retries, rate wait, total |

## Run algorithm

1. `INSERT OR IGNORE` the checkpoint.
2. Take the lease with one conditional UPDATE: only if the lease is free or expired **and** the feed is due.
3. `idle` → start a new scan at page 1 and reset the counters. `scanning` or `error` → **resume** at `current_page − 1` (a one-page overlap).
4. For each page, up to `maxPagesPerRun`:
   - `listNdr` (rate-gated; the client retries 5xx and timeouts);
   - ingest the page in **one D1 batch** (one transaction);
   - **then** advance `current_page` to `next_page` and add to the counters (fenced).
5. `next_page = null` → scan complete: `idle`, `last_completed_scan_at`, `last_scan_json`, `next_run_after = now + interval`.
6. Errors:
   - 429 → `next_run_after = now + Retry-After`;
   - 5xx, timeout or invalid envelope → `status = error`, exponential backoff, same page;
   - a non-advancing `next_page` → error (no infinite loop).

The page count is never hardcoded. The seeded tenant has 2,000 NDRs = 40 pages, and tests cover 40 pages, 45 pages and `next_page = null`.

**Crash safety.** A crash after the batch but before the checkpoint update re-ingests that page on the next run, and dedupe makes that a no-op. A crash while holding the lease blocks the feed until `lease_until` (5 min). Then the next runner resumes from the checkpoint, not from page 1. This is tested by killing a runner on page 13.

## Ingestion and dedupe

- **Primary key:** `UNIQUE(tenant_id, ndr_id)`. Ids are deterministic (`case_ = sha256(tenant|ndr_id)`), so a webhook and the poller racing on one NDR produce one case and one `ndr_ingested` timeline entry.
- **Secondary safeguard:** `UNIQUE(tenant_id, shipment_id, attempt_no)` (tenant + AWB + attempt).
- **Known ids are pre-selected per page**, so a repeated scan costs one SELECT per page and no crypto.
- **PII:** name, phone and address are stored only as `v1.` ciphertext. The contact identity is `HMAC(tenant|brand|normalized phone)`. The courier remark is stored masked. Timeline details hold ids and codes only.
- **Lifecycle:** a newer attempt consumes reattempts verified before it (`consumed_at`). Ingestion never changes `shipments.status`, because list items carry no status.

## Pagination is not snapshot-consistent (residual limitation)

The TMS paginates a live list by offset. During a scan:
- **an NDR added** ahead of the current page shifts items forward. Items are re-read (duplicates), and the newcomer itself is missed until the next scan;
- **an NDR removed** (for example closed by a reattempt) ahead of the current page shifts items back. One item can slide onto a page already read and be **skipped in this scan**.

Mitigations:
- full scans recur (open feed: 15 min after completion);
- every resumed run re-reads one page;
- the closed feed reconciles separately;
- webhooks (once registered) deliver new NDRs directly.

Both cases are tested: the skipped or new item is caught by the next scan.

**Residual:** an NDR can be ingested up to one scan interval plus one scan duration late (~35 min worst case with defaults), and earlier only if a webhook arrives. Polling cannot guarantee exactly-once-per-scan delivery against a moving offset list. Dedupe guarantees no duplicates.

## Capacity

- At 20/min/key, background may use 15/min. A full 40-page scan needs ≥ 2.7 min of background budget. Measured with the real limiter on a fake clock: 40 pages, no 60 s window above 15 background requests, duration ≥ 120 s.
- With the defaults (10 pages per 5-min cron), polling averages about 2 requests per minute, so customers keep at least 5 reserved slots plus most of the remainder.
- No per-shipment fetches happen during scans.
- Measured live numbers are in `docs/stage-2-verification.md`.
