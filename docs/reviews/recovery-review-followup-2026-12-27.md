# Recovery review follow-up, 2026-12-27

Second independent review of the TMS write and recovery path, same tree as `consent-review-followup-2026-12-27.md`. The first is `2026-12-27-recovery-review-findings.md`.

**Partial.** The reviewer lost access to the worktree part-way and ran nothing.

## Findings as reported

1. **BLOCKER. The retry after an uncertain write ignores what its own read shows.** `executor.ts` 317-328. Attempt 1 times out; the read shows an RTO, a TMS-side opt-out or another booking; only "did ours land" is examined, so attempt 2 is sent. Expected: stop on RTO or opt-out keeping the earlier attempt unresolved; another booking or a non-`NDR` status goes to human review.
2. **BLOCKER. Recovery resends without the booking, status or date guards.** `executor.ts` 206-229. `recover()` never calls `evaluateWriteGuards` or `validateReattempt`: (a) it overwrites a booking made by someone else, (b) it submits a date that has passed, (c) it writes in any status other than RTO.
3. **IMPORTANT. `cancelled` or `failed` while an earlier attempt may still land.** `executor.ts` 301, 305. After an ambiguous attempt 1, a 429 over 60 s or a 4xx on attempt 2 settles the row and frees the reattempt slot. Expected: stay `unknown`, or read first.
4. **IMPORTANT. A write on a snapshot older than 30 s.** `executor.ts` 186-198, 304; `http-client.ts` 119-130. A 429 wait of up to 60 s is followed by a POST without a new read or guard.
5. **IMPORTANT. Recovery has no takeover or conversation check.** `scheduled.ts` 79, `executor.ts` 150. A claimed row whose worker died is sent by the cron even after a takeover or a later "no". To confirm: whether takeover or "no" already blocks on an in-flight row.
6. **IMPORTANT. A few bad rows can stop recovery for every tenant.** `scheduled.ts` 77-88, `d1-action-ledger.ts` 256-266. (a) one undecryptable payload rejects the whole `findStale`; (b) a `portFor` that throws leaves the row at the head of the queue.
7. **IMPORTANT, depends on the gate's wait limit. The claim lease is not fenced.** `executor.ts` 296-318, `d1-action-ledger.ts` 203-249. A slow read can outlive the 120 s lease; two workers then act on one row, and a late update can throw or overwrite.
8. **MINOR, same condition. Local rate-budget deferrals can use up all attempts with nothing sent.** `executor.ts` 302-304, `http-client.ts` 322.
9. **MINOR. The operator timeline records an unresolved write as denied.** `operator-actions.ts` 195.
10. **MINOR. A result can be lost between the ledger and the case.** `scheduled.ts` 79-82, `operator-actions.ts` 138-156: the ledger row is final before the case, shipment and timeline batch runs.

From the lead, same day:

11. **`service.ts` step 4b.** When the final eligibility read is "unknown" after a write that was not verified, the write's timeline and case outcome are dropped.

## Not reviewed

The rest of `service.ts` (`superseded()`, `outcomeStmts`, commit paths, reminders), `engine.ts`, `takeover-rules.ts`, `src/worker/do` including the production rate gate, `tms-credential-store.ts`, the ledger triggers and indexes in migrations 0001 and 0002, all tests and `fake-tms.ts`, and whether the earlier recovery findings are closed.
