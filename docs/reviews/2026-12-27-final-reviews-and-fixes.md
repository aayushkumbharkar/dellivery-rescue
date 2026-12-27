# Independent reviews of consent and recovery, second round (2026-12-27)

Two read-only reviews of the uncommitted consent and recovery work. Both said "not ready". What was found and what was done:

## Consent

| # | Finding | Result |
|---|---|---|
| 1-5, 9 | Phrases read wrongly: address text as an opt-out, time limits as permanent, missed STOPs, complaints that lift a hold, permission not recognised | Rules reworked in `stop.ts` and `contact-preference.ts`; `test/unit/consent-heldout.test.ts` (155 cases) |
| 6 | A stored STOP could stay unconfirmed | Every turn without a reply brings the owed confirmation; `409 OPT_OUT_SAVED` |
| 7 | Starting an existing chat repeated its opener after an opt-out or during a hold | Checked first |
| 8 | An opt-out while the opener was being written left the case open | The case closes in the same transaction |
| 10 | Stale console text for a hold | Corrected |
| 11 | Weak tests | They now book to the end and count TMS requests |

## Recovery

| # | Finding | Result |
|---|---|---|
| 1 | **Blocker**: a booking could be sent after a later customer message that had been refused | `customer_wrote_at`; shipments with a running turn are left alone |
| 2 | More than 50 D1 queries in one cron run | One action per run; a test counts the queries |
| 3 | An expired booking was lost if its outcome could not be stored | Recorded by a later run |
| 4 | A rate limit or a refusal dropped a confirmed booking silently | Tried again later, or sent to Ops |
| 5, 8 | Unreadable rows blocked the others or never reached a person | Outcome recorded without the payload; Ops after an hour |
| 6, 9 | Late recording could overwrite newer data or record twice | Conditions inside the transaction |
| 7 | The console showed an open write as not done | "Not confirmed yet: it may still go through" |
| 10 | An operator's write was not checked again for the holder | Checked at the moment of sending |
| 11 | Cost of the late-outcome query | Window of 2 hours |
| 12 | Weak tests | `test/workers/review-followup-2.test.ts` |
