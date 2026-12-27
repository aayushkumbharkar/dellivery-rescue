# Stage 2 decisions and assumptions

Stage 2 covers the TMS adapter, the shared rate limit, the durable ledger, NDR ingestion and the webhook receiver. This document adds to `stage-1-decisions.md`; it does not replace it. Where Stage 2 changes a Stage 1 rule, the change is stated here, and the Stage 1 text stays as the historical record.

## 1. Preflight corrections to Stage 1 (review findings)

| # | Stage 1 behaviour | Stage 2 behaviour | Where |
|---|---|---|---|
| P1 (superseded 2026-12-27 by `docs/contact-policy.md`) | A verified opt-out blocked **every** later action insert. | A verified opt-out blocks only **new recovery writes started by a customer or the system**: reattempt, address, payment mode and RTO with `created_by ≠ operator`. It never blocks recording the opt-out itself, delivery-status sync, timeline/audit rows, read-after-write reconciliation, or completion of an action already running (UPDATEs are never blocked). STOP is never turned into an RTO or a cancellation. | `action-guards.ts` (`initiator`), migration 0002 trigger `shipment_actions_no_customer_write_after_opt_out` |
| **P1, current** | The rule above let a running action complete after an opt-out, and let operators write. | **Owner decision, 2026-12-27.** An opt-out overrides every recovery write, whoever starts it. It is checked immediately before each TMS write: first attempt, retry and recovery. A write the TMS had already received is reconciled to its real outcome and never repeated. Recording the opt-out, status sync and audit rows are never blocked. STOP is never turned into an RTO or a cancellation. | `executor.ts` (`runWriteLoop`, `recover`), `D1ActionLedger.optedOut`, `action-guards.ts`, migration 0006 trigger `shipment_actions_no_write_after_opt_out` |
| P2 | After a verified RTO, **no** action could be inserted, opt-out included. | RTO still blocks every recovery action, operators included. An opt-out can still be **recorded** after an RTO, because communication preferences outlive the shipment. | guards, trigger `shipment_actions_no_write_after_rto` |
| P3 | A verified reattempt held the "active booking" slot forever. | The record stays `verified` forever (history), but it is marked `consumed_at` when a newer failed attempt for the shipment arrives. That releases the one-active-booking slot. `consumed_at` is set once and cannot be cleared. | migration 0002, `NdrIngestor`, `ActionLedger.consumeReattempts` |
| P4 | There was no shipment-status freeze, but the docs implied that terminal meant "reattempt scheduled". | `shipments.status` is the **last observed TMS status** (free text). Any status can move to any later observed status, for example REATTEMPT_SCHEDULED → DELIVERED. The only terminal state is a **verified RTO**. That is supported by policy, not by TMS enforcement (Stage 0.5: the TMS accepts a reattempt after RTO). Audit history is append-only; the shipment lifecycle is not frozen. | schema test "a reattempt-scheduled shipment can progress" |
| P5 | Per-AWB serialization could be read as process-local. | Serialization is an **atomic D1 claim**. Inserting the ledger row is the claim, and unique indexes decide the winner across isolates, duplicate messages, conversations and the poller. Stale claims are taken over by one conditional UPDATE (`claimStale`, expired lease) and reconciled by a read, never by a blind resend. | `D1ActionLedger`, `ActionExecutor.recover` |
| P6 | The "no-secrets" smoke test ran `wrangler dev --env-file .env.example`, so `.dev.vars` was never validated. | Checked by experiment on wrangler 4.177: plain `wrangler dev` loads **only** `.dev.vars` (`.env` is ignored while `.dev.vars` exists), and `wrangler dev --env-file X` loads **only** X (`.dev.vars` is not loaded). `npm run dev:api` now checks `.dev.vars` by name first. The smoke profile is `config/smoke.env` (fake, valid-shaped keys, no TMS key). | `scripts/check-env.mjs`, `docs/tms-operations-runbook.md` |
| P7 | When the TMS pincode check was unavailable, the engine proceeded. | Unknown serviceability → honest hand-off, no write (contract §5). | `engine.ts`, test "unknown serviceability… no write" |

## 2. Stage 2 decisions

- **D2-1: one budget per key, priority shares inside it.** `TmsKeyGate` (one DO per HMAC fingerprint of the key) books every HTTP attempt: list pages, lookups, reads, pincode checks, writes, verification reads, retries and failures. The policy is 20/min/key (live hard limit 30). Background may use at most `limit − interactiveReserve` = 15 slots per window, and interactive at most `limit − backgroundFloor` = 18. So customers always keep 5 slots, and polling always keeps 2.
- **D2-2: exact sliding-window limiter.** A slot at t is granted only if every 60 s window that contains t still has room. The Stage 1 "±W span" check was replaced because future background bookings could wrongly push an interactive request into the next window (found by a Stage 2 test).
- **D2-3: callers defer instead of waiting long.** `reserve(…, maxWaitMs)` books nothing if the slot is further away than the caller may wait (Worker: 15 s interactive, 20 s background). The client reports that as `rate_limited`. For a write this means "definitely not sent", which is safe.
- **D2-4: reads retry in the transport; writes never do.** GET: up to 4 attempts with full-jitter exponential backoff (250 ms base, 4 s cap) on network, timeout and 5xx; up to 2 waits after a 429 with Retry-After ≤ 60 s; 4xx never retried. POST: exactly one attempt per call. The executor reads before any retry and reuses the same key and payload.
- **D2-5: 429 on a write is "not applied".** It is retried with the same key after the pause if Retry-After ≤ 60 s, otherwise deferred.
- **D2-6: deterministic ids for ingestion.** Case, shipment, customer and brand ids are hashes of tenant + TMS identity, so a webhook and the poller racing on one NDR write the same rows.
- **D2-7: the webhook is token-gated, the payload is untrusted.** The TMS documents no signature, so none is invented. See §3 of `docs/tms-adapter.md`.

## 3. [ASSUMPTION]s added in Stage 2

1. **[ASSUMPTION]** A newer failed attempt (higher `attempt_no`, `attempted_at` after the reattempt's `verified_at`) means the booked reattempt was used, so it is consumed. No DELIVERED status has been observed live (Q-T8 open), so delivery cannot be used for this yet.
2. **[ASSUMPTION]** NDR list items carry no status. Ingestion therefore never changes `shipments.status`; only shipment reads do. An NDR seen on the closed feed sets `ndr_cases.tms_status = 'closed'`, which is **not** a rescue outcome (`outcome` stays NULL).
3. **[ASSUMPTION]** An NDR with a reason code outside the five documented codes is counted as an invalid record and not ingested (fail closed; the schema CHECK forbids it). It shows in `invalid_records`.
4. **[ASSUMPTION]** An NDR whose phone does not normalize to an Indian mobile is ingested without a customer identity (`noContact` count). It cannot be contacted until fixed.
5. **[ASSUMPTION]** Webhook bodies with the same SHA-256 within 10 minutes are duplicates and skip the TMS re-read. A different body for the same AWB is re-read, and dedupe still yields one case.
6. **[ASSUMPTION]** Poll cadence: cron every 5 min. The open feed runs at most 10 pages per run and rescans 15 min after completing. The closed feed runs at most 5 pages per run and rescans 60 min after completing. A full open scan of 2,000 NDRs therefore spreads over about 4 runs (~20 min), using about 2 of the 15 background slots per minute on average.
7. **[ASSUMPTION]** The deployment tenant id is derived from the configured key's fingerprint (`tnt_<24 hex>`), so it is stable across restarts and needs no extra config.
8. **[ASSUMPTION]** Webhook path tokens are HMAC(`WEBHOOK_SECRET`, tenant). Rotating `WEBHOOK_SECRET` requires re-registering the webhook URL.

## 4. Stage 2 review outcome (2026-12-24): requirements for later stages

The owner reviewed the eight assumptions above before the Stage 2 commit. **All eight remain assumptions**, not confirmed facts. The review agreed the following requirements for later stages. They are **not implemented in Stage 2**; the "today" column states current behaviour.

| # | Requirement | Related assumption | Today (Stage 2) | Must hold by |
|---|---|---|---|---|
| R1 | **Closed NDRs never receive automated outreach.** Before any automated message or reminder, check `ndr_cases.tms_status` and do a fresh shipment read; a case closed on the TMS gets no automated contact. | #2 | The closed feed sets `tms_status = 'closed'`; there is no outreach code yet. | Stage 3, before any outbound message |
| R2 | **Unknown reason codes are quarantined for Ops.** An NDR with a reason code outside the documented five is kept as a reviewable Ops item (PII-safe), not only counted. | #3 | Counted as `invalid` and not ingested; no Ops queue yet. | Before the Ops console / pilot |
| R3 | **NDRs without a contact identity go to Ops.** An NDR whose phone does not normalize is visible to Ops for manual handling. | #4 | Ingested without identity and counted as `noContact`; no Ops queue yet. | Before the Ops console / pilot |
| R4 | **Tenant identity is explicit and independent of the TMS-key fingerprint.** The fingerprint identifies the key only (rate gate, credential lookup); rotating the key must not change the tenant id. | #7 | Tenant id is derived from the key fingerprint (`tnt_<24 hex>`). | Before any remote deployment |

Review notes on the other assumptions:
- **#1:** the code consumes a verified reattempt when an NDR arrives with `attempt_no > 1` and `attempted_at` later than the reattempt's `verified_at`. The timestamp is the deciding condition; attempt numbers are not compared to the booking. If this assumption is wrong, the booking slot stays held and the case goes to human review (safe direction). Revisit once a DELIVERED status is observed (Q-T8).
- **#5, #6, #8:** accepted as defaults for now. Re-measure the cadence (#6) after the first remote deploy. Document `WEBHOOK_SECRET` rotation (#8) in the runbook before webhook registration.
