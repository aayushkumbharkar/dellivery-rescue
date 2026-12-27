# Recovery / opt-out policy review: open findings (2026-12-27)

Reviewer's verdict: not ready. Code under review is uncommitted in `/home/aayush/projects/dr-wt/stage456` (branch `integration-4-5-6`).
All findings come from reading only: nothing was run or reproduced, and nothing is fixed yet. "HEAD" labels are inferred from the diff. Verify each one, then fix it test-first.

1. **High: the opt-out check is not immediately before the write.** `executor.ts:278`; `http-client.ts:117`; `client-factory.ts:20`.
   The check passes, then `client.write` waits in `gate.acquire` for up to 15 s (20 s for cron recovery). A STOP in that wait is followed by the POST. The gate wait is on HEAD.
   Fix: re-check after `acquire`, before `fetch`, via a pre-send callback that returns a definite "not sent".
2. **High: an agent reply can be committed after an opt-out.** `service.ts:870-888`.
   The suppression check at 870 passes, then `turnEligibility` (877) makes two TMS reads; a STOP there does not stop the reply. `turnCommitHead` has no suppression condition. The opener batch (469) is also unguarded (smaller window).
   Fix: add `NOT SUPPRESSED_SQL` to that head except for the opt-out confirmation; fall back to `commitStopInProgress`.
3. **Medium: a STOP sent during a running turn loses its confirmation.** `service.ts:542, 547, 740, 796, 870`. New.
   A: the running turn commits `opted_out` silently, then the waiting STOP takes the silent branch at 740. B: a lease wait over 20 s gives STOP a 409; the resend is silent, and without a resend the TMS opt-out is never attempted.
   `contact-policy.test.ts` checks only `stop.kind`, so it misses A.
   Fix: decide "confirmation owed" from stored state, not a per-request flag.
4. **Medium: "Don't call me before 5 pm. STOP" can be lost.** `service.ts:509`; `engine.ts:210-218`. New.
   `isOptOut` is false for the whole text; only the engine sees the remaining "STOP". TMS down: error at 792 and nothing stored. Takeover or escalated: the engine never opts out.
   Fix: `isOptOut` also tests the text left after removing preferences for a standalone STOP.
   CONFLICT with consent finding 4 ("never run the STOP command on `rest`", because `Stop, don't call me` becomes a global opt-out). Needs one rule covering both.
5. **Medium: a production opt-out with no contact identity is not stored.** `service.ts:516`. On HEAD.
   NO_CONTACT case taken over, link shared, STOP while the TMS is down: only a timeline event exists, so an operator can still message and book.
   Fix: a shipment-level block. The D1 trigger forbids shipment scope in production, so it needs a migration or an owner decision.
6. **Low: an operator opt-out during an agent booking hides the outcome.** `operator-actions.ts:170`; `service.ts:681`. On HEAD.
   The fence bump makes the turn's commit fail; the ledger says `verified`, the mirror and timeline never show the booking.
   Fix: write action results outside the conversation fence.
7. **Low: `unknown` rows can stay forever.** `scheduled.ts`, `NO_TMS_KEY` / `TENANT_CONFIG` early returns.
   Recovery is skipped for all tenants when the deployment key or tenant is missing; the new "leave `unknown`" path depends on it.
   Fix: run recovery before those returns, using `portFor`.

Read and found sound: `optedOut` SQL (NULLs, tenant, brand, evaluator scope); migration 0006 on existing rows; the TMS opt-out call is not blocked; queued and leased recovery rechecks apart from finding 1; reminder and operator-send suppression inside the update; opt-out kept on a missing provider or credential.

`docs/contact-policy.md` currently claims the check is "immediately before every TMS write". That is not true until finding 1 is fixed.
