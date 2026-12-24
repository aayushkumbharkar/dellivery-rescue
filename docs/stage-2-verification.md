# Stage 2 verification

**Date:** 2026-12-24 (Thu, IST). **Toolchain:** Node 26.13.1, wrangler 4.177, vitest 4.1.12 + @cloudflare/vitest-plugin 1.13.2.

Evidence falls into four classes, which are kept apart:
- **L1:** local mocks (Node unit tests);
- **L2:** local workerd/D1 (miniflare);
- **L3:** live TMS sandbox;
- **L4:** remote Cloudflare, **not tested**.

## 1. Commands and results

| Command | Class | Result |
|---|---|---|
| `npm run typecheck` (4 tsconfigs) | — | clean, 0 errors |
| `npm run test:unit` | L1 | 11 files, **232/232** |
| `npm run test:workers` | L2 | 7 files, **109/109** |
| `npm test` (unit + workers) | L1+L2 | 18 files, **341/341** |
| `npm run eval:gold` | L1 | 9/9; gold 300/300 on action, field, language, script and readback at the Wed, Fri and Sat clocks; 0 privacy violations; 0 forbidden actions; Sunday-adjusted cases Fri 50, Sat 47 (unchanged from Stage 1) |
| `npm run build` | — | OK; web 68.7 KiB gzip; worker dry-run 154.4 KiB gzip |
| `npm run test:e2e` | L2 (`wrangler dev --env-file config/smoke.env`) | **2/2** |
| `npm run test:live` | L3 | **13/13**, 304 s |
| `node scripts/check-env.mjs --profile live` | — | all required names valid (names only) |
| Secret scan (tracked + untracked-not-ignored files) | — | 7 secret values checked (2 TMS keys, 5 local keys) in 141 files: **0 hits**; 0 forbidden paths committable |
| Pilot PII scan (same files) | — | 3,596 values: **0 hits** |

## 2. Local evidence by requirement (L1/L2)

| Requirement | Test(s) |
|---|---|
| Bearer auth, paths, query, payloads, URL encoding | `tms-http-client.test.ts`: "auth, paths, payloads" (12 tests) |
| Normalization; missing safety-critical fields fail closed | same file: "normalization and fail-closed parsing" (10) |
| Sanitized errors and logs (no key, AWB, phone or message) | "sanitized errors and logs" (3) |
| Timeouts, network errors, 5xx backoff, 429 + Retry-After, no 4xx retry | "GET retries" (15), "writes are never retried blindly" (5) |
| Webhook URL refusal (empty, http, localhost, example, IP, internal, not allow-listed) | "webhook registration guard" (9) |
| Shared 20/min across client instances, failures and retries counted, separate keys, priority without starvation | "Shared per-key budget" (3); `coordination.test.ts` property tests (20 runs × 300 reservations: total ≤ 20, interactive ≤ 18, background ≤ 15 per window) |
| DO: parallel reservations ≤ 20 per window, pause, deferral, persistence, stats, fingerprint identity | `durable-objects.test.ts` (TmsKeyGate 5, DurableRateGate 2) |
| Migration 0002 triggers and indexes | `d1-schema.test.ts` (opt-out narrowed, operator allowed, running action completes, one opt-out, consumed reattempt, status progression, JSON checks) |
| D1 ledger: create, duplicate, same/different key, parallel claims (10 and 5 racers → 1 winner), RTO, opt-out, metadata, finality, `claimStale` race, restart persistence, executor on D1 | `d1-action-ledger.test.ts` (16) |
| Credential store: round-trip, nonce uniqueness, wrong key, AAD binding, version mismatch, rotation, missing secret, revocation | `tms-credential-store.test.ts` (8) |
| Poller: 40 pages, 45 pages, `next_page=null`, repeat scan, bounded runs + overlap, lease, mid-scan crash, 500, 429, timeout/network, invalid envelope, duplicate pages, non-advancing page, invalid records, insert or remove mid-scan, webhook/poller race, closed reconciliation, PII at rest, consumption | `ndr-poller.test.ts` (23) |
| Real limiter during a full scan (fake clock): 40 pages, ≤ 15 background per window, duration ≥ 120 s | same file, "rate budget during a full scan" |
| Webhook: token gate, untrusted payload, re-read, duplicate, out-of-order, garbage, 413; cron with and without a key | `webhooks-and-cron.test.ts` (9) |
| Executor Stage 2 semantics (same key across retries, 429 same key, stale recovery, single recoverer, live lease not stolen) | `action-executor.test.ts` (25) |

## 3. Live sandbox (L3), tenant `t0f85c1bb`

**Setup:**
- One new isolated tenant, created with `scripts/live/create-sandbox-tenant.mjs`: 2,000 seeded NDRs.
- The key is stored in the gitignored `.dev.vars.stage2` and was never printed.
- All requests went through the real `TmsKeyGate` DO at 20/min.
- Writes happened **only** on the 7 synthetic NDRs created by the run. The AWB prefix and membership were asserted before every write.
- Seeded shipments were only read.

**Raw outputs (gitignored):** `eval-output/stage2-live-console.txt`, `eval-output/stage2-live-report.json`.

| Check | Result |
|---|---|
| Auth with a wrong key | 401 `UNAUTHORIZED`, 1 attempt (no retry) |
| Open feed, full scan via the real poller into local D1 | **40 pages, 2,000 processed, 2,000 new, 0 duplicates, 0 invalid**, total 2,000. Duration **180.2 s**; 46 HTTP requests (40 × 200, **6 × 500, all retried and recovered**); rate wait 174.9 s (max single wait 58.6 s). The background share of 15/min is the bottleneck, as designed. |
| Closed feed scan | 1 page, 0 records (fresh tenant) |
| Lookup / shipment / pincode on a seeded AWB | found (`open`) / `NDR`, not opted out / valid and serviceable. Unknown AWB: lookup empty, shipment 404 → `not_found`. |
| Reattempt | verified on a fresh read, 1 attempt |
| Idempotency replay (same key + payload) | 200 with `Idempotent-Replay: true` |
| Conflicting payload, same key | refused by the ledger **before** any TMS request |
| Duplicate booking (new date) | blocked locally, `REATTEMPT_ALREADY_ACTIVE`, 0 writes sent |
| Address update | serviceability checked, written, verified |
| Prepaid | verified; `payment_link` is present and equals the shipment read |
| RTO | verified; a later reattempt blocked locally (`RTO_TERMINAL`), 0 writes |
| Opt-out | verified; a customer reattempt blocked locally (`OPTED_OUT`), 0 writes; shipment read (`opted_out=true`) and lookup still work |
| Lost response (write applied, response dropped by a fetch wrapper) | reconciled by read → verified, **1 write sent** |
| Sunday (2026-12-27, inside today..+3) | local policy blocks it (`SUNDAY`, 0 writes). **One** harness probe on a synthetic AWB: **TMS returns `422 SUNDAY`**, so the server does enforce Sunday. This resolves the Stage 0.5 open item [UNK]. |
| Requests in total | 86: 200 × 68, 201 × 7, 401 × 1, 404 × 1, 422 × 1, **500 × 8**, **429 × 0** |
| POSTs to shipments | 8: 6 executor writes, 1 replay probe, 1 Sunday probe |
| TmsKeyGate stats | granted interactive 38, background 47, deferred 0, pauses 0, max wait 58.6 s, limit 20 |
| D1 ledger after the run | reattempt verified × 2, address × 1, payment_mode × 1, rto × 1, opt_out × 1 |

**Harness probes.** The replay and the Sunday probe call `HttpTmsClient.write` directly, bypassing `ActionExecutor`. They exist only to observe TMS behaviour on synthetic records; production code has no such path. Each was sent once and not repeated.

**Not done live, by design:**
- webhook registration (needs a deployed HTTPS endpoint and approval);
- repeated overwrite experiments;
- any write to seeded shipments.

## 4. Remote Cloudflare behaviour (L4): not tested

Nothing has been deployed. Not verified:
- DO behaviour across real isolates and colos;
- D1 remote latency and batch limits;
- cron trigger timing and `waitUntil` limits;
- Free-plan CPU and request limits;
- secret binding in production;
- the webhook path from the TMS to the Worker.

Local workerd results are **not** proof of production behaviour. This work makes **no deployment-readiness claim**.

## 5. Definition of done: status

| # | Item | Status |
|---|---|---|
| 1 | All routes in the adapter | done (L1, L3 for list, lookup, shipment, pincode, 5 writes and sandbox NDR; webhook registration is guarded and not called) |
| 2 | Real sandbox responses handled | done (L3) |
| 3 | Shared limiter concurrency-tested | done (L1, L2, L3: 0 × 429 live) |
| 4 | 429 and 500 handling verified | 500: L1/L2/L3 (8 live 500s recovered). 429: L1/L2 only; no live 429 occurred because the gate prevented it. Stage 0.5 observed the live 429 shape. |
| 5 | D1 ledger persists across restarts | done (L2: new ledger instance, crash/stale recovery) |
| 6 | Key–payload binding enforced | done (L2, L3) |
| 7 | Duplicate reattempts blocked locally | done (L2, L3) |
| 8 | RTO protection | done (L2, L3) |
| 9 | Opt-out without breaking reconciliation | done (L2, L3) |
| 10 | 2,000 NDRs via pagination, no duplicates | done (L2 fake, L3 live: 2,000 / 40 pages / 0 duplicates) |
| 11 | Poller recovers after interruption | done (L2: mid-scan crash, 500, 429, timeout) |
| 12 | Credentials encrypted and out of logs | done (L2; scans) |
| 13 | Local workerd suite passes | done (109/109) |
| 14 | Docs with exact evidence | this document |
| 15 | No raw data or secrets committed | done (scans repeated in WSL before the local commit, see §6; no remote, nothing pushed) |

## 6. WSL Linux re-verification (pre-commit, 2026-12-24)

After review, the repository was copied to a Linux-native WSL directory, and the local checks were re-run there before the first Stage 2 commit. **This section is local evidence only (L1/L2).** It adds no live TMS evidence: the live suite was **not** re-run, and the L3 results in §3 come from the earlier Windows run. Their raw outputs (`eval-output/stage2-live-*`) are gitignored and stay in the Windows working copy.

**Environment:** WSL2 Ubuntu, Linux x64, Node 24.13.1, npm 11.8.0. Platform binaries are the Linux builds (`workerd-linux-64`, `@esbuild/linux-x64`). §1 records Node 26.13.1 on Windows; `engines` requires Node ≥ 22.

**Test timeout adjustment (test files only).** In WSL, the first two full `npm test` runs had 4 and then 1 timeout at Vitest's 5 s default, with no assertion failures. The affected tests are CPU-heavy, and the unit and workers projects run in parallel. Alone they took 1.6–3.0 s. Each of these four tests now has an explicit 30 s per-test timeout. Assertions, coverage, parallelism, the global timeout and production code are unchanged.

| Test | File | Constant |
|---|---|---|
| Stage 2 config: 20/min holds for random mixed-priority bursts (property check) | `test/unit/coordination.test.ts` | `PROPERTY_CHECK_TIMEOUT_MS` |
| property: per-priority caps also hold in every window, and grants are never earlier than now | `test/unit/coordination.test.ts` | `PROPERTY_CHECK_TIMEOUT_MS` |
| ingests all 2,000 seeded-size NDRs over 40 pages… | `test/workers/ndr-poller.test.ts` | `FULL_SCAN_TIMEOUT_MS` |
| does not assume 40 pages: 2,230 NDRs -> 45 pages | `test/workers/ndr-poller.test.ts` | `FULL_SCAN_TIMEOUT_MS` |

**Results after the adjustment (WSL, local only):**

| Command | Class | Result |
|---|---|---|
| `npm test`, run 1 | L1+L2 | 18 files, **341/341**, 0 failed, 0 skipped (slow tests 2.0–5.2 s) |
| `npm test`, run 2 | L1+L2 | 18 files, **341/341**, 0 failed, 0 skipped (slow tests 2.4–4.9 s) |
| `npm run eval:gold` | L1 | 9/9; gold 300/300 on every metric at the Wed, Fri and Sat clocks; 0 privacy violations, 0 forbidden actions; Sunday-adjusted Fri 50, Sat 47 |
| `npm run test:e2e` | L2 | 2/2 |
| `npm run build` | — | OK (includes typecheck); web 68.74 KiB gzip; worker dry-run 154.38 KiB gzip |
| Secret scan (count-only) | — | 7 values in 142 committable files: 0 hits; 0 forbidden paths |
| Pilot PII scan | — | 3,596 values: 0 hits |
| Credential-pattern scan | — | 0 credential hits; the only 10-digit hits are synthetic test sentinels |
| `git diff --check` | — | clean |

Remote Cloudflare (L4) remains **not tested**.
