# Handoff: opt-out and contact-preference fixes (2026-12-27)

Worktree `/home/aayush/projects/dr-wt/stage456`, branch `integration-4-5-6`, HEAD `5020652`. Everything is uncommitted; preserve it.
Owner decisions: see the owner's latest brief (also needed by the next session). Findings: `docs/reviews/2026-12-27-{recovery,consent}-review-findings.md` in the worktree.
WSL has ~3 GB RAM: at most typecheck + unit + ONE workers process at once.

## Done in this session (last run: 152 tests in the 2 files below passed; nothing else re-run since)
- `src/domain/policy/contact-preference.ts` rewritten: one reading of the text for preferences and opt-outs. Exports `readContactPreferences(text, now, {addressField})` -> `{preferences[], rest} | null`, `refusesMessages`, `withoutPreferences`, `resolveBound`, `UNRESOLVED_HOLD_MS`. `no_call` now has `until: number | null`.
- `src/domain/policy/stop.ts`: STOP as its own sentence is an opt-out; new `isOptOutMessage(text)`.
- `test/unit/contact-preference.test.ts` rewritten. `docs/reviews/` created.
- The old export `readContactPreference` is GONE. `engine.ts` and `service.ts` still import it, so the typecheck and most suites fail until the next step.

## Confirmed by reading the code: all 7 recovery findings and consent findings 3 and 9 are genuine. Not yet fixed.

## Planned changes (tests first, whole-flow worker tests)
1. **Engine** (`pref` branch): use `readContactPreferences(text, now, {addressField: state.awaitingField !== null})`; one acknowledgement per preference. If `rest` is null or "yes" and a readback is pending: acknowledgement + the readback again. "no": run it as a normal turn (clears the pending booking). Never run the STOP command on `rest`.
2. **Service**: `isOptOut` -> `isOptOutMessage`; store ALL preferences; pass `addressField` from the conversation row (state `collecting_fields` and `awaiting_field` set) so engine and service agree.
3. **Pre-send check**: `TmsPort.write(..., beforeSend?)`; `http-client.send` calls it after `gate.acquire`, before `fetch`; new `WriteOutcome` `{kind:"not_sent", code}`. Executor passes the opt-out check and keeps the loop-head check; `not_sent` + an earlier ambiguous attempt stays `unknown`. `buildEngine` moves `refuseWrite` (takeover) into the same hook. `FakeTms.write` must honour it. `AttemptMeta.outcome` gains `not_sent`.
4. **Reply after STOP**: `turnCommitHead` gets an extra `NOT SUPPRESSED_SQL` condition when it carries messages, except the opt-out confirmation; if refused and suppressed, fall back to `commitStopInProgress`. Opener: make the conversation insert conditional on no opt-out; the message foreign key then rolls the batch back; restart the start flow.
5. **One confirmation**: add `customer_opt_outs.confirmed_at` (backfill = `created_at`). Owed = customer-sourced row with `confirmed_at` NULL and no other matching row confirmed or sourced operator/tms. Claimed inside the fenced commit. Replaces the per-request `optOutJustRecorded`. Sent in live, `human_takeover`, `escalated` and `opted_out` chats, also when the TMS or credential is unavailable. Closed, ineligible and finished cases stay silent (Stage 3 D3-11 tests).
   Tests to change on the owner's decision: `closed-during-conversation` ~line 538 (TMS down), `console-takeover` line 71, `contact-policy` (TMS down, escalated, credential), perhaps `e2e/console.spec.ts` line 236.
6. **Shipment scope without a phone**: production opt-outs and preferences use scope `shipment` when the conversation has no `contact_hmac`; take the brand from the shipment row. Always check suppression in `startConversation`, not only with a phone. Operator opt-out: same fallback instead of 422 `NO_CONTACT_IDENTITY` (`review-fixes.test.ts` line 121). `SUPPRESSED_SQL`: also match the contact through the shipment's `customer_identifiers`.
7. **Migration 0006** is not applied to any database found (the worktree's local DB stops at 0005), so it can still be edited: drop both evaluator-only shipment triggers; for production allow shipment scope only when `contact_hmac` IS NULL; allow `until_at` on `no_call`; add `confirmed_at`. Update `d1-schema.test.ts`.
8. **Fail closed**: if the local opt-out insert fails, return a retryable 503 (`OPT_OUT_NOT_RECORDED`), no confirmation, no turn.
9. **Real outcome kept**: when a turn's commit is refused after a write, store that write's timeline event and shipment mirror outside the fence.
10. **Cron**: run stale-action recovery before the `NO_TMS_KEY` / `TENANT_CONFIG` returns, using `portFor`.
11. **Templates**: `noCallNoted(lang, until)` says only that this chat will not call. Console: show the no-call end time (`d1-contact-preferences.current`, `routes/console.ts`, `web/console/{api.ts,CaseDetail.tsx}`).
12. **Docs**: `docs/contact-policy.md` (several statements and assumption 2 are now wrong), `docs/execution-ledger.md`, pointer in `docs/stage-1-decisions.md`.

Then: the owner's 10-point verification list, a separate final reviewer, and only then Stage 7 (G2.1-G2.3, G1.3, then BX).
Decision to report: "Don't call me before 5 pm STOP" with no punctuation is read as call-only.
