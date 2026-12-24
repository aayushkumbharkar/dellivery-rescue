# Stage 3 verification

Evidence for Stage 3 (commit `be3442d`, accepted as the baseline) and for the closed-during-conversation hardening that follows it (D3-10 in `stage-3-decisions.md`). Evidence levels:

- **Mock:** the deterministic `MockProvider`; no real model.
- **Local:** workerd + local D1 + Durable Objects with the fetch-level fake TMS and a fake business clock.
- **Live:** the sandbox TMS. Since the baseline, live runs are **read-only** (GET only; any other method is refused locally before it is sent).

## Commands and results (after the hardening)

| Command | Result |
|---|---|
| `npm test` | 24 files, all tests pass (unit + workers) |
| `npm run typecheck` | clean (4 tsconfigs) |
| `npm run eval:gold` | 17 tests pass (below) |
| `npm run test:e2e` | 2/2 pass |
| `npm run build` | passes (`wrangler deploy --dry-run`; no deploy) |
| `npm run test:live:stage3:readonly` | 4/4 pass, GET only |
| secret scan / test-output PII scan | 0 keys, 0 PII (only the known `sk_fake_key_*` literals in a unit test) |
| `git diff --check` | clean |

## Gold (300 conversations × Wed / Fri / Sat)

Engine-level and through the actual HTTP API (`createApp` → service → D1 + DOs → fake TMS):

- action, fields, language, script, readback: **1.0** at every clock;
- forbidden writes 0; privacy 0 (provider requests and logs); contract, persistence, ledger, reminder and "Done before verified" failures 0; Sunday adjustments 0 / 50 / 47;
- **closed-case gate 0 failures.** Per gold conversation:
  - its NDR closes after the run → two restarts return no messages;
  - a twin case is opened, then closed by RTO → restarts do not re-serve the opener, and the customer's first gold turn is recorded silently with no AI call (conversation `ineligible` / `NDR_CLOSED`);
  - a case closed at first contact → no messages, `ineligible` / `NDR_CLOSED`;
  - no TMS write from any of it;
- **open-case gold unchanged:** the aggregate API and engine reports are byte-identical to those produced on the accepted baseline (field-by-field diff).

Held-out paraphrases (mock): 3/8, failures HLD001, HLD002, HLD003, HLD007, HLD008 (unchanged; Stage 4).

## Closed-during-conversation hardening (local)

`test/workers/closed-during-conversation.test.ts`:

| Scenario | Asserted |
|---|---|
| Open at start, closed (RTO) before the next message | `200 {"messages":[]}`; no provider call; no write; conversation and case `ineligible` / `NDR_CLOSED`, case `closed`, `tms_status = closed`; reminder job and actor timer cancelled; message stored encrypted (`v1.`, no plaintext, `masked_body` NULL); exactly one `conversation_closed` with reason `ndr_closed_during_conversation`; later messages silent, no TMS read, no write, no duplicate event |
| Closed during a pending reminder, customer writes first | no reminder ever; one closure event; no `reminder_suppressed` |
| Closed during a pending reminder, reminder fires first | `INELIGIBLE:NDR_CLOSED` once; later message silent; no duplicate events |
| Closed after the turn's first check, before the reply is committed (during the provider call) — D3-12 | the generated readback is discarded: `{"messages":[]}`, no outbound row, no `readback_sent`; `ineligible` / `NDR_CLOSED` with one `conversation_closed` (`stage: pre_reply`); reminder cancelled; message stored encrypted; next message silent |
| Same, NDR closed but shipment unchanged / TMS unavailable at the final check | Ops (`NDR_SHIPMENT_CONFLICT`) / `503 TMS_UNAVAILABLE`, nothing persisted, the resend is answered |
| NDR still open, shipment becomes `RTO_CONFIRMED` during the provider call (final check reads both) | reply discarded; `needs_ops_review` / `NDR_SHIPMENT_CONFLICT`; exactly one `escalated_to_ops` (`stage: pre_reply`), no `conversation_closed`, no `readback_sent`, opener only; later messages silent, no write, no second escalation |
| Both still eligible at the final check | reply committed and returned; the turn made 2 NDR lookups and 2 shipment reads |
| Final check: shipment read fails (NDR lookup ok) / NDR lookup fails | `503 TMS_UNAVAILABLE`, no reply, nothing persisted; the resend is answered |
| Closed between the gate and the confirmation's write | the executor's fresh read blocks the write; the handoff reply is discarded; `policy_denied` recorded once; never "Done" |
| STOP on a closed case — D3-11 | silent; shipment-scope suppression; TMS opt-out written via the executor; one `opt_out_recorded`; no provider call, no recovery write |
| STOP on a silenced closed case, production scope | contact-scope suppression (tenant + brand + 64-hex HMAC), TMS opt-out written |
| STOP on a finished conversation (verified booking) | silent; opt-out written; `verified_closed` / `resolved` kept |
| Duplicate STOP (`STOP`, `STOP`, `stop`) | one confirmation, one suppression row, one TMS opt-out, one `opt_out_recorded` |
| STOP after a rejected TMS opt-out / during a TMS outage | suppression immediate; the next STOP writes the opt-out; no second confirmation; no reminder afterwards |
| `stop it` on a closed case | ordinary silent message: no suppression, no write |
| Finished conversation (verified reattempt closes the NDR) | later message silent; state `verified_closed` and case `resolved` kept; one closure note; no further reads |
| Closed before a repeated evaluator message | repeats silent and recorded; one closure event |
| NDR closed but shipment still a plain NDR | `needs_ops_review` / `NDR_SHIPMENT_CONFLICT`; one `escalated_to_ops`; no provider call |
| NDR no longer returned | `needs_ops_review` / `NDR_STATUS_UNKNOWN` |
| TMS 500 on the NDR lookup / on the shipment read | `503 TMS_UNAVAILABLE` + `Retry-After`; nothing persisted; state, case and reminder unchanged; recovers on resend |
| TMS timeout | same; recovers when the TMS answers |

**TMS request cost (D3-12, final check reads NDR and shipment).** An ordinary assistant reply costs up to **4 eligibility reads**: an NDR lookup and a shipment read at the start of the turn, and both again immediately before the commit. A reply reporting a same-turn verified write skips the final check; a turn that writes adds the ActionExecutor's own reads. With `TMS_RATE_LIMIT_PER_MINUTE=20` per key, the theoretical ceiling is **5 ordinary replies per minute per key** (20 ÷ 4), shared by every conversation on that key; beyond it a turn answers `503 TMS_RATE_LIMITED`. Transport retries of a failed read count against the same budget, so the real figure under faults is lower.

Also: `test/unit/case-eligibility.test.ts` (turn eligibility, incl. disagreement rules), `test/workers/reminders.test.ts` (fire-time disagreement → Ops), `test/workers/conversation-lease.test.ts` (refused commit after a verified write: the resend is now silent).

## Live (read-only)

`npm run test:live:stage3:readonly`, sandbox tenant, GET only, 0 requests blocked:

- fresh start on a closed sandbox NDR → no messages, `ineligible` / `NDR_CLOSED`;
- restart of a conversation (opened state seeded locally, because closing a sandbox NDR would be a write) whose NDR is now closed → same id, no messages, twice;
- a customer message on that conversation → the gate read the live NDR and shipment → `ineligible:NDR_CLOSED` (the live shipment agreed), `200 {"messages":[]}`, the message stored encrypted, no AI call, no write;
- 8 TMS requests, all GET; one transient sandbox `500` on a shipment read was retried by the transport and succeeded.

No synthetic NDRs were created and no live write was made for the hardening.
