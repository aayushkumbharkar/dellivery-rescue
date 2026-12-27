# Stage 3 decisions and assumptions

Stage 3 covers NDR case management, durable conversations and the evaluator API. This document adds to `stage-1-decisions.md` and `stage-2-decisions.md`; it does not replace them. Where Stage 3 changes an earlier rule, the change is stated here, and the earlier text stays as the historical record.

Stage 3 is **not** the real AI agent. Every conversation in this stage uses the deterministic `MockProvider` behind the same privacy boundary that Stage 4 will use. There is no customer chat UI, no Ops console, no WhatsApp/SMS/voice channel and no remote deployment.

## 1. The Stage 2 review requirements (R1–R4)

| # | Requirement | Stage 3 implementation | Evidence |
|---|---|---|---|
| R1 | Closed NDRs never receive automated outreach. | `evaluateEligibility` runs **before the first message**: fresh NDR lookup (status) + fresh shipment read. It runs again **at reminder fire time** and, as `evaluateTurnEligibility`, **before every customer message** (D3-10). Closed, RTO, opted-out, booked or unreadable cases get a **non-outbound** conversation: no message, no LLM call, no write, plus a timeline reason. | `test/unit/case-eligibility.test.ts`, `test/workers/eval-api.test.ts` (eligibility block), `test/workers/reminders.test.ts` (R1 at fire time), live: closed-case suppression |
| R2 | Unknown reason codes are quarantined for Ops. | Unknown, empty and malformed codes are **stored**: `reason_code = 'UNKNOWN'`, original code kept (scrubbed, ≤ 64 chars) in `reason_code_raw`, case `needs_ops_review`, timeline `escalated_to_ops`. No LLM call, contact or action. A schema CHECK forces `UNKNOWN ⇒ eligibility = needs_ops_review`. | `test/unit/case-eligibility.test.ts`, `test/workers/ndr-poller.test.ts`, `test/workers/eval-api.test.ts`, `test/workers/d1-schema.test.ts` |
| R3 | NDRs without a contact identity go to Ops. | The phone is validated **locally** (`normalizePhone`, never the LLM). Unusable phones: the case is persisted as `needs_ops_review` / `NO_CONTACT`, with no customer identity and no outbound message. Never discarded. | same files |
| R4 | Tenant identity is explicit. | `TMS_TENANT_ID` (production) and `EVAL_TENANT_ID` (evaluator) are validated **configuration**. The `tnt_<fingerprint>` derivation is removed. Readiness reports a missing or invalid id by name, and cron/evaluator traffic stops (no fallback tenant). A key already registered to another tenant is refused (409 / `TENANT_CONFIG:TMS_API_KEY`). The fingerprint is used only for credential lookup and the rate gate, and never appears in a response. | `test/unit/tenant-config.test.ts`, `test/workers/webhooks-and-cron.test.ts` (rotation keeps the tenant, no orphaned cases), `test/workers/eval-api.test.ts` (409, rotation), `test/workers/api.test.ts` |

**Superseded Stage 2 assumptions:** #3 (unknown reasons were dropped as invalid) → R2. #4 (no-contact NDRs were ingested silently) → R3. #7 (tenant derived from the fingerprint) → R4. Only `attempt_no < 1` still counts as an invalid record.

## 2. Stage 3 decisions

- **D3-1 Eligibility order.** The first matching rule wins (`src/domain/cases/eligibility.ts`):
  1. AWB mismatch → Ops.
  2. Unknown reason → Ops.
  3. NDR status:
     - closed → ineligible;
     - status unknown → Ops (or ineligible if closed locally);
     - open on the TMS but closed locally → Ops (conflict).
  4. Shipment:
     - not found or unreadable → Ops;
     - RTO → ineligible;
     - opted out → ineligible;
     - status other than NDR → Ops;
     - existing booking → Ops (never silently overwritten).
  5. No usable contact → Ops.
  6. Suppressed (opt-out) → ineligible.
  7. No enabled brand actions → Ops.

  Only an eligible case gets the opener.
- **D3-2 A non-outbound conversation still has an id.** The evaluator always receives a valid `conversation_id`. Closed and quarantined cases get `messages: []` both at start and on every later turn. The conversation row (`ineligible` / `needs_ops_review`) stores no state or customer ciphertext.
- **D3-3 One live conversation per case; starting again resumes.** A repeat `POST /conversations` for the same AWB returns the same id:
  - before the customer has replied, with the stored opener (re-served, not re-sent);
  - afterwards, with `[]`.

  A start race is settled by the unique index, and the loser resumes the winner.
- **D3-4 Credential binding.** The supplied key is validated by the NDR lookup **before** it is stored. It is then stored AES-GCM encrypted under the configured tenant and activated (`activated_at`). Each conversation records its own `credential_id`, so a later key rotation never changes which key an existing conversation uses. Evaluator credentials expire 7 days after they were last supplied.
- **D3-5 Turn serialization (revised by review fix B, migration `0004`).**
  - The turn lease lives in **D1**, on the conversation row: `lease_owner`, `lease_expires_at` (wall clock, 180 s for a turn, 60 s for a timer) and `lease_fence`.
    - Acquisition is one conditional `UPDATE … WHERE lease free or expired … RETURNING lease_fence`, and it increments the fence.
    - A second turn polls for up to 20 s and then gets `409 CONVERSATION_BUSY`.
    - No process-local or Durable Object lock is part of correctness. The DO keeps only the takeover epoch and the timer.
  - The engine runs first; nothing is persisted before the commit.
  - **One fenced commit per turn.** The whole turn is one D1 batch, which D1 runs as a transaction:
    - **Statement 0** is the fenced head. It applies the state transition, `last_inbound_at` and the reminder cancellation, and bumps `version`, **only if** all of these still hold: same `version`, same `lease_owner`, same `lease_fence`, and `lease_expires_at > now`.
    - **Every other statement** carries `EXISTS(conversation at version + 1 with this owner and fence)`: the inbound message, outbound messages, timeline events, `reminder_jobs` cancellation, case outcome and the shipment mirror.
    - If the head does not apply, the batch writes **nothing**. The API answers `409 TURN_SUPERSEDED` and the customer resends. This covers an expired lease, a newer turn, a takeover or a moved version.
  - **Takeover** bumps `lease_fence` and `version` and clears the owner, so an in-flight turn or timer can never overwrite it. The DO takeover epoch is still re-checked before the reply is built.
  - **Timers** take the same D1 lease without waiting; when it is busy, the alarm retries in 5 s. The reminder claim (`reminder_count 0 → 1`, no reply since the version read), the reminder message, its timeline entry and the escalation job are now one fenced transaction. So are the escalation and the fire-time ineligibility transition.
  - **TMS writes are outside this transaction.** They go only through the `ActionExecutor` (per-AWB lock, ledger, idempotency key, verification), and a refused commit does not roll them back. Test: the resend after a refused commit does **not** write again; see §4 for the customer-visible effect.
  - Tests: `test/workers/conversation-lease.test.ts` (8 tests):
    - lease expired before persistence;
    - a newer turn takes the expired lease;
    - a takeover during a turn;
    - concurrent turns;
    - a verified write with a refused commit;
    - lease acquisition and fencing;
    - a timer blocked by a turn;
    - a reminder fenced off by a customer reply.
- **D3-6 Reminders. D1 is the truth, the actor is the mechanism.**
  - The opener schedules a `reminder_jobs` row (`rj_<conv>_reminder`) and an actor alarm.
  - At fire time: `decideReminderTimer`, then suppression, then a fresh R1 eligibility re-check, then an **atomic claim** (`reminder_count 0 → 1`). The reminder is persisted as an outbound message plus timeline, and the escalation job is scheduled.
  - Escalation is claimed the same way and moves the conversation and case to `escalated` (Ops).
  - Duplicate alarms, the cron sweep and restarted actors cannot send a second reminder: every effect is a conditional D1 claim.
  - The cron sweep re-arms alarms for overdue scheduled jobs.
  - Tests and the gold eval drive the same workflow with a fake clock through `fireTimer` (`armTimers: false`).
- **D3-7 Error contract.** Errors are `{error:{code,message}}` with codes only:
  - `400`: `BAD_REQUEST`, `MESSAGE_TOO_LONG` (> 4,000 chars).
  - `401`: `TMS_UNAUTHORIZED` (the TMS rejected the key; nothing is stored).
  - `404`: `NOT_FOUND` (flag off), `NDR_NOT_FOUND`, `CONVERSATION_NOT_FOUND` (also for another tenant's id and for malformed ids).
  - `409`: `CREDENTIAL_TENANT_CONFLICT`, `CONVERSATION_BUSY`, `TURN_SUPERSEDED` (the turn lost its fenced lease before committing; nothing was recorded; resend).
  - `502`: `TMS_REJECTED`.
  - `503`: `CONFIG_INVALID`, `PROVIDER_UNAVAILABLE`, `TMS_RATE_LIMITED` (+ `Retry-After`), `TMS_UNAVAILABLE`, `CREDENTIAL_UNAVAILABLE`, `CONVERSATION_STATE_UNAVAILABLE`.

  There is never a `202` and never a success status for unverified work. Success bodies are parsed through the strict response schemas before they are sent.
- **D3-8 Model reference.** The model sees `ref_<16 letters>`, a hash of the conversation id. Letters only, because the fail-closed `llm-guard` correctly blocks any 5+ digit run; a first hex version randomly blocked turns during development (found by the API tests). The conversation id itself is a capability and never reaches the model.
- **D3-10 Eligibility before every customer message (hardening after the Stage 3 review).**
  - **Where:** inside the fenced turn (D3-5), after the conversation's own credential is loaded and **before** the engine, so before any AI-provider call, agent reply or ActionExecutor action.
  - **What:** a fresh NDR lookup and a fresh shipment read through the existing TMS adapter (interactive priority), then `evaluateTurnEligibility` (`src/domain/cases/eligibility.ts`): the existing deterministic rules plus the NDR ↔ shipment consistency check ([ASSUMPTION] 12).
  - **Which conversations:** in-progress states (`opened`, `awaiting_reply`, `collecting_fields`, `awaiting_confirmation`, `executing`) and finished states that still answer (`verified_closed`, `escalated`, `closed_polite`; [ASSUMPTION] 14).
  - **Eligible:** the turn continues exactly as before (gold unchanged; the aggregate reports are byte-identical to the accepted baseline).
  - **Confirmed closed (`NDR_CLOSED`) during an in-progress conversation:** one fenced D1 transaction:
    - the customer's message, encrypted as every message (`v1.` AES-GCM, AAD-bound), plus `message_inbound`;
    - conversation → `ineligible` / `NDR_CLOSED`, `reminder_status` cancelled;
    - case → `eligibility = ineligible`, `status = closed`, `tms_status = closed`;
    - every scheduled `reminder_jobs` row cancelled (and the actor timer);
    - the shipment mirror updated from the fresh read;
    - one timeline event `conversation_closed` `{state: ineligible, stage: turn, code: NDR_CLOSED, reason: ndr_closed_during_conversation}`;
    - response `200 {"messages":[]}` (the existing success contract).

    Later messages: recorded, silent, no TMS read, no duplicate event.
  - **Disagreement / other ineligibility:** the same transaction with `needs_ops_review` (or `ineligible` for e.g. `SHIPMENT_OPTED_OUT`) and one `escalated_to_ops` (or `conversation_closed`) event.
  - **Unknown (TMS unavailable):** no AI call, no reply, no action, nothing persisted, no state change; the existing retryable error ([ASSUMPTION] 13).
  - **Race inside one turn:** closed by D3-12.
  - Tests: `test/workers/closed-during-conversation.test.ts`, `test/unit/case-eligibility.test.ts` (turn block), `test/workers/reminders.test.ts` (disagreement at fire time), the API gold closed-case gate (now also sends the customer's first turn to an opened-then-closed twin case), `test/live/stage3-readonly.live.test.ts` (live, GET only).
- **D3-11 STOP is honoured whatever the eligibility.** Only the existing exact standalone command (`isStandaloneStop`: trimmed, case-insensitive `STOP`). *(Extended 2026-12-27, `docs/contact-policy.md`: a natural-language opt-out is honoured in the same way, and both are recorded before the turn waits for its lease. Owner decision B of the same day: in a closed or finished chat the customer gets one confirmation and the TMS is not called.)*
  - **Where:** in the fenced turn, before the silent paths. In-progress, agent-held conversations whose case is eligible keep the existing engine path (one confirmation; gold unchanged). Everywhere else the service honours it directly: closed / `ineligible` / `needs_ops_review`, finished (`verified_closed`, `escalated`, `closed_polite`), already `opted_out`, human takeover, eligibility unknown, or a contact already suppressed.
  - **What:** local suppression in the established scope (evaluator: shipment; production: tenant + brand + contact HMAC; `resolveOptOutScope`), then the TMS opt-out through the `ActionExecutor` (`createdBy: agent`). No reply, no provider call, no recovery action, no eligibility read.
  - **Idempotent:** the suppression insert is `INSERT OR IGNORE`; the ledger makes a verified or unresolved opt-out a no-op without a TMS call; `opt_out_recorded` is written once per conversation; the action event only when the executor actually ran.
  - **Retry:** a failed (rejected) or deferred (TMS unreadable) opt-out is retried by the customer's next STOP. An uncertain write that cannot be resolved stays `needs_human_review` (existing policy).
  - **State:** in-progress conversations become `opted_out` (case `closed` / `opt_out`; reminders cancelled) unless the same turn found the case ineligible, which wins (D3-10). Every other state and case outcome is kept.
- **D3-12 Final eligibility check before a reply ([ASSUMPTION] 16).** After the engine and immediately before the fenced commit, when the turn has a reply to send, a fresh NDR lookup and a fresh shipment read run again and `evaluateTurnEligibility` evaluates both (an open NDR with an RTO-confirmed shipment is `NDR_SHIPMENT_CONFLICT`).
  - **Eligible:** the reply is committed and returned as before (two extra reads).
  - **Not eligible:** if the case is confirmed closed or contradictory, the generated reply is discarded and the D3-10 handling applies (event `stage: pre_reply`). The engine's own timeline events (intent, confirmation, action result, opt-out) are still recorded once; `readback_sent` and the outbound message are not.
  - **Unknown:** no reply; the existing retryable error; nothing persisted.
  - **Exempt:** a reply that reports this turn's own **verified** write (our reattempt or RTO is what closes the NDR).
- **D3-9 Shipment mirror.** After a **verified** action, the local `shipments` row mirrors the confirmed result: booking date/slot, RTO, opt-out, payment mode. The TMS stays the source of truth, and every start and reminder re-reads it.

## 3. [ASSUMPTION]s added in Stage 3, reviewed

Each assumption keeps its original wording. Below it, the review gives:

- **Status:** accepted, needs modification or unresolved.
- **Consequence:** what the code does because of it.
- **Blocks:** whether it blocks a future stage.

No assumption blocks Stage 4.

1. **[ASSUMPTION]** An NDR whose reason code is empty or malformed (not `^[A-Z][A-Z0-9_]{0,63}$`) is treated like an unknown code: stored as `UNKNOWN`, with the scrubbed original in `reason_code_raw`, and quarantined. Lower-case versions of known codes are **not** mapped to the known code (exact match only).
   - **Status:** accepted.
   - **Consequence:** a malformed or lower-case code produces no outreach. The case goes to Ops as `needs_ops_review` / `UNKNOWN_REASON_CODE` and keeps the original for diagnosis. The failure mode is extra Ops work, never wrong outreach. No such code appears in the gold data or in the sandbox listings seen so far.
   - **Blocks:** nothing. Revisit only if a live feed shows systematic case variants (then a normalization addendum, not a silent mapping).
2. **[ASSUMPTION]** A closed status observed earlier is never overwritten by a later `open` lookup (closed → open is treated as a conflict for Ops, not a reopening).
   - **Status:** accepted (fail safe).
   - **Consequence:** a genuinely reopened NDR gets no automated outreach until a person resolves the conflict (`NDR_STATUS_CONFLICT` → Ops).
   - **Blocks:** nothing in Stage 4/5. Stage 6 must give Ops a way to resolve the conflict (accept the reopening and re-run eligibility). Until then, D1 must be changed by hand. Recorded as a Stage 6 input.
3. **[ASSUMPTION]** One evaluator tenant per deployment (`EVAL_TENANT_ID`). All evaluator keys belong to it, each as its own credential row. It must differ from `TMS_TENANT_ID`, and an existing production tenant with that id is refused.
   - **Status:** accepted.
   - **Consequence:**
     - Evaluator traffic is isolated from production data.
     - Shipment-scope opt-out applies only to evaluator tenants.
     - A missing or invalid `EVAL_TENANT_ID` makes `/api/eval/*` answer `503 CONFIG_INVALID`, with no fallback tenant.
     - Several independent evaluators would share one tenant. Their credential rows stay separate, but their cases share a tenant scope.
   - **Blocks:** nothing. The Stage 8 deployment must set `EVAL_TENANT_ID`; it is listed in `.env.example` and checked by `env:check`.
4. **[ASSUMPTION]** Evaluator credentials are kept 7 days after they were last supplied. A conversation whose credential has expired answers `503 CREDENTIAL_UNAVAILABLE` instead of using another key.
   - **Status:** accepted. The 7-day value is a default for the owner to confirm; it is one constant (`EVAL_CREDENTIAL_TTL_MS`).
   - **Consequence:**
     - A conversation idle for more than 7 days cannot continue.
     - Since fix B, the customer's message is still recorded in a fenced inbound-only commit before the 503.
     - The conversation never borrows another key.
     - Production credentials (`expiresAt: null`) are unaffected.
   - **Blocks:** nothing.
5. **[ASSUMPTION]** The reminder covers only "no reply to the opener" (kickoff: one reminder, then Ops). Any customer message, STOP, opt-out, takeover or ineligibility cancels it. A reminder is never re-armed after a takeover is released.
   - **Status:** accepted. It matches the kickoff rule: one reminder, then it comes to my team.
   - **Consequence:**
     - A customer who replies once and then goes silent mid-flow gets no reminder. The case stays in its state for Ops queues (Stage 6).
     - After a released takeover, follow-up is the operator's job.
     - Since fix B, the cancellation commits atomically with the customer's message. A reminder racing a reply is fenced off (tested).
   - **Blocks:** nothing. Stage 6 should show "silent mid-flow" cases in a queue. That is a console feature, not a change to this rule.
6. **[ASSUMPTION]** In Stage 3 the reminder is **persisted** as an outbound message of the web-chat conversation (`channel: web_chat_persisted` in the timeline). No WhatsApp or SMS is sent, and no delivery is claimed. The Stage 5 UI shows it.
   - **Status:** accepted for Stage 3. One related product question is **unresolved** (below).
   - **What happens today:**
     - At fire time, one fenced D1 transaction writes:
       - the reminder text as an encrypted outbound `messages` row, from `agent`, at the next `seq`;
       - `reminder_sent` with `channel: web_chat_persisted`;
       - `message_outbound`;
       - the escalation job.
     - **No WhatsApp, SMS, e-mail, push or voice message has been sent by any stage, and none is claimed.** The timeline detail is tested to contain no `whatsapp`, `sms` or `delivered` wording (`test/workers/reminders.test.ts`).
     - The evaluator API does not return the reminder: its contract has no polling endpoint. The `no_reply` gold check reads it from D1.
   - **How it becomes visible in Stage 5:** the customer chat UI opens a conversation from a signed link and loads its history through a new read endpoint. The endpoint verifies the link, is tenant-scoped, and reads server-side via `ConversationRepository.listMessages`, which decrypts and orders by `seq`.
     - The reminder is an ordinary outbound agent message in that history, so it renders in the thread in order.
     - It appears when the customer opens or refreshes the chat, or on the UI's next poll while the page is open. Stage 5 must build the history endpoint and that refresh; neither exists yet.
   - **Unresolved (owner decision):** a web-chat reminder reaches only a customer who opens the link again. Reaching one who does not would need an outbound channel (WhatsApp/SMS), which is out of scope and needs approval for a paid or telephony service.
   - **Blocks:** Stage 5 needs the history endpoint (planned work, not a blocker). A real notification channel is not needed for Stages 4–6.
7. **[ASSUMPTION]** `messages.masked_body` is left NULL. Free text can carry new PII (an address the customer types) that no scrubber can recognise, so the AES-GCM body is the only copy, and Ops tooling decrypts it server-side (Stage 6). Plaintext conversation metadata is limited to state, language, script, stage, field **names**, the chosen day/slot and codes.
   - **Status:** accepted for Stage 3. **Needs extending in Stage 6**; this changes behaviour but needs no schema change.
   - **Why an empty masked body with an encrypted body is acceptable now:**
     1. Nothing in Stages 3–5 reads `masked_body`. The evaluator API answers from the engine. The Stage 5 chat shows the customer their own messages, decrypted server-side for that one conversation.
     2. A stored masked copy can only be as good as the scrubber at write time. A missed name, landmark or typed address would then sit in plaintext forever, which breaks the privacy invariant (sensitive columns are `v1.` ciphertext). NULL cannot leak.
     3. The ciphertext is bound by AAD to tenant + conversation + message id, so it cannot be replayed into another row.
     4. The privacy gold checks assert zero plaintext PII in D1 columns, and NULL passes them by construction.
   - **What must change in Stage 6:**
     - The Ops console needs a masked preview, because PII is masked by default (M5).
     - It should be produced **at read time**, server-side, from the decrypted body: the same deterministic extraction/tokenizer (`domain/privacy/extract.ts`) replaces recognised spans with tokens, and anything uncertain is withheld.
     - Unmasked text is shown only to an authorised role, with an audit entry.
     - Read-time masking means scrubber improvements apply to old messages too.
     - `masked_body` stays NULL unless the owner later approves storing it.
   - **Blocks:** nothing before Stage 6. It is a Stage 6 design input.
8. **[ASSUMPTION]** An unreadable TMS at reminder fire time means no reminder and Ops review (fail closed), not a retry loop.
   - **Status:** accepted (safety first). Its cost needs measuring.
   - **Consequence:** a TMS outage at fire time moves every reminder due in that window to `needs_ops_review` without a reminder. That is safe (no outreach to a case that might be closed) but can load Ops after an outage. The GET transport's own bounded retries (D2-4) run first.
   - **Blocks:** nothing. Revisit after Stage 8 measures remote failure rates. A bounded deferral (for example one re-fire 10 minutes later) before Ops would be a new owner decision.
9. **[ASSUMPTION]** The evaluator's `preferred_language` from the NDR is used for the opener when the brand supports it; otherwise English. Replies follow the customer's language and script (unchanged engine rule).
   - **Status:** accepted.
   - **Consequence:** the opener language comes from TMS data, and unsupported values fall back to English. Replies always follow the customer's own language and script. Gold language and script accuracy are 1.0 through the API at all three clocks.
   - **Blocks:** nothing. Stage 5 may let the customer switch language in the UI, which changes only the opener of a new chat.

### Assumptions added by the Stage 3 review fixes

10. **[ASSUMPTION]** A turn that loses its fenced lease before committing records **nothing**, including the customer's message, and answers `409 TURN_SUPERSEDED`. The client resends.
    - Alternatives were considered and rejected:
      - recording the inbound message without its state transition breaks the consistency rule (requirement B.3);
      - recording it in a later separate commit could interleave with the newer turn.
    - A takeover therefore makes the in-flight message be resent. The resend is recorded under the takeover, with no agent reply (tested).
11. **[ASSUMPTION]** The TMS write of a refused turn is not undone: TMS writes are not transactional with D1. The ActionExecutor's ledger row and the TMS booking stand. The conversation and the local shipment mirror stay at their prior state until a later turn or Ops reconciles them.

### Assumptions added by the closed-during-conversation hardening (D3-10)

12. **[ASSUMPTION]** "Confirmed closed" needs both reads to agree: the NDR lookup says `closed` **and** the shipment shows a closure the live TMS produces (booked / `REATTEMPT_SCHEDULED`, or `RTO_CONFIRMED`; `docs/tms-sandbox-verification.md` §3.5). A closed NDR whose shipment is still a plain unbooked `NDR`, a closed NDR with no shipment, and an open NDR with an RTO shipment are **disagreements** → `needs_ops_review` (`NDR_SHIPMENT_CONFLICT` / `SHIPMENT_NOT_FOUND`). An NDR the lookup no longer returns is `NDR_STATUS_UNKNOWN` → Ops, not closed.
    - **Consequence:** the start gate is unchanged (a closed NDR at first contact is still simply `NDR_CLOSED`; no outreach either way). The reminder fire-time re-check uses the same disagreement rule when the shipment is readable.
13. **[ASSUMPTION]** TMS unavailability during the gate (5xx, timeout or network after the transport's bounded retries, rate limit, or a rejected key) is **unknown eligibility**, not a decision: the turn answers the existing retryable errors (`503 TMS_UNAVAILABLE` + `Retry-After`, `503 TMS_RATE_LIMITED` + `Retry-After`, `503 CREDENTIAL_UNAVAILABLE`, `502 TMS_REJECTED`), persists **nothing** (the client resends, as with `TURN_SUPERSEDED`), and changes no state, case or reminder.
    - **Consequence:** a temporary outage never closes or escalates a valid case. Human review still follows the existing policy: if the outage persists until the reminder is due, the reminder re-check sends the case to Ops ([ASSUMPTION] 8). The customer's message is not stored while the TMS is unreachable.
14. **[ASSUMPTION]** Finished conversations that the engine still answers with a fixed handoff text (`verified_closed`, `escalated`, `closed_polite`) are gated too, but keep their final state and the case keeps its outcome (`resolved` is never rewritten as `ineligible`). Only `eligibility_code` is recorded on the conversation; later messages are then silent without further TMS reads. `opted_out`, `ineligible`, `needs_ops_review` and `human_takeover` are already silent and are not gated.
    - **Consequence:** after a verified reattempt (which closes the NDR on the TMS), a later "thank you" gets no automated reply; the "Done" message was already sent.
15. **[ASSUMPTION]** (revised by D3-11) The gate passes `suppressed: false`, so a suppressed contact still produces the existing `opted_out` state rather than `ineligible` / `OPTED_OUT`. A STOP is honoured on every conversation, closed or finished included, with the suppression and the TMS opt-out write; outside the in-progress eligible path it gets **no** confirmation message (a confirmed-closed case gets no outbound message, D3-10).
16. **[ASSUMPTION]** (D3-12) The final check re-reads both the NDR and the shipment and applies `evaluateTurnEligibility` unchanged, so an open NDR with an RTO-confirmed shipment suppresses the reply and goes to Ops (`NDR_SHIPMENT_CONFLICT`). A reply reporting this turn's own verified write is exempt. When the final check cannot read the TMS, the turn answers the retryable error and persists nothing; an action the executor already finished in that turn (not verified, since a verified one is exempt) stays in the ledger (`shipment_actions` is its record), but that turn writes no timeline event for it.

## 4. Known limitations (honest list)

- **Mock understanding only.** The held-out paraphrase set scores 3/8 for the mock, both engine-level and through the API (failures HLD001, HLD002, HLD003, HLD007, HLD008). The Stage 3 brief mentions "8 paraphrase failures", but the measured result is **5 failures out of 8** held-out paraphrases; it is reported as measured. Nothing was tuned against these cases. Stage 4 (real model) owns the improvement.
- **Lease overrun (fixed by review fix B).** A stale turn can no longer write message rows; see D3-5.
  - **Remaining edge case:** if a confirmation's verified TMS write lands and its commit is then refused (the lease overran 180 s, or a takeover hit that exact window), the customer gets `409`.
  - On resend, the pre-turn gate (D3-10) sees the booking-closed NDR and the turn is silent; the conversation becomes `ineligible` / `NDR_CLOSED`. (Before D3-10 the existing booking was routed to Ops.) Either way there is one write and no unverified "Done", but the customer never hears "Done" for that booking.
  - Turns are bounded far below 180 s: each interactive TMS wait is ≤ 15 s.
- **Closed after start (resolved by D3-10).** The restart is still answered with no messages. The conversation row itself is not changed at restart: the next customer message runs the pre-turn gate, which closes it (or escalates it) before any AI call, reply or action. The reminder re-checks R1 at fire time.
- **Race window inside one turn (narrowed by D3-12).** A reply is now re-checked immediately before it is committed. What remains: the milliseconds between the final reads and the commit; and a write in the turn still relies on the ActionExecutor's fresh-read guards, which block it when the closure shows on the shipment (booking or RTO; tested) but not for a closure that leaves the shipment a plain `NDR` (a disagreement never observed live).
- **TMS cost of the checks.** Each customer message of an in-progress (or finished, still-answering) conversation costs two interactive reads before the engine and two more before a reply (up to four), on top of the executor's own reads. The per-key budget (`TMS_RATE_LIMIT_PER_MINUTE=20`) therefore allows at most five such replies a minute per key (see `stage-3-verification.md`); beyond that the turn answers `503 TMS_RATE_LIMITED` + `Retry-After` (existing contract). A burst of seven messages on one key within a second hits it (the privacy test now spreads its turns over two evaluator keys). In production one tenant key is shared by all its conversations.
- **STOP during a TMS outage.** Suppression is local and immediate; the TMS opt-out is retried only by the customer's next STOP (or Ops), not by a background job.
- **No production chat endpoint yet.** `takeoverConversation` / `releaseConversation` exist as services (tested) with no HTTP route; the Ops console is Stage 6. Production (`channel: chat`) conversations use the same service once Stage 5 adds signed links.
- **Remote behaviour untested.** No deploy in Stage 3: DO alarms, the cron sweep and D1 latency have only run locally (workerd/miniflare).
- **Live sandbox observation:** one transient `500` on a shipment read during the live run was retried by the GET transport (D2-4) and succeeded.
