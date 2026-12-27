# Evaluation plan

## 1. Strategy

Evaluation comes in three layers, and each must pass before a stage is accepted:

1. **Deterministic unit and contract tests.** Policy engine, date/slot validator, PIN syntax, STOP detector, output guard, PII masker, ledger state machine, TMS adapter (against a local fake TMS that can inject 429, 5xx, timeouts and lost responses). No LLM and no network.
2. **Gold replay.** The 300 supplied conversations are replayed end to end through `POST /api/eval/conversations` and `/messages` against the sandbox (or the fake TMS in CI), then scored against gold.
3. **Synthetic boundary suite.** Engineering tests the gold set does not cover. They are **labelled synthetic** and never mixed into gold scores.

The LLM runs at temperature 0. Gold replay is run 3× on a 60-conversation stratified sample to measure variance before any threshold is accepted.

## 2. Operational metric definitions (console, M5)

All metrics are computed per tenant and brand, over a chosen time range, from the timeline/ledger (never from LLM claims).

| Metric | Exact definition |
|---|---|
| Cases | Distinct (tenant, ndr_id) ingested in the range. |
| Contact attempted | Cases with ≥ 1 outbound message created (opener or reminder). |
| Contact confirmed | Cases where the channel confirms delivery: the customer opened the signed chat link, sent ≥ 1 message, or (voice) the call was answered. |
| Engaged | Cases with ≥ 1 inbound customer message. |
| Resolved | Cases that reached a terminal outcome: a verified action (reattempt, address, prepaid, RTO, opt-out), polite closure, or a no-promise/redirect conversation that ended in a verified action or a customer decline. Escalations and `needs_human_review` are **not** resolved. |
| Reattempt scheduled | Cases with a `verified` reattempt or address-update ledger action. |
| Rescued | Reattempt-scheduled cases whose shipment later reaches `delivered`, as seen in a TMS shipment read or a closed-NDR read. **Unmeasurable** until Q-T8 is answered; the console then shows "n/a", not 0. |
| Reattempt success rate | Rescued ÷ reattempt scheduled (cases whose reattempt date has passed only). Matches the brief's "> 70%" target. |
| RTO | Cases with a verified RTO write, plus cases where the TMS reports RTO for another reason (shown as separate counts). |
| Opt-outs | Cases with a committed local suppression. Sub-count: TMS opt-out verified. |
| Escalations | Cases handed to Ops (reminder exhausted, validation failed N times, policy conflict, human request, `needs_human_review`), counted by trigger. |
| Time to first contact | First outbound message − NDR attempt time (median and p90). Measures the 30-minute target. |
| Resolution time | Resolved timestamp − case created (median and p90). Measures the "< 2 h median" target. |
| Cost per rescued shipment | Σ variable cost (LLM tokens × configured price, voice minutes, SMS if any) over the cohort ÷ rescued. When rescued = 0 or unmeasurable, show cost per verified action instead, clearly labelled. |
| RTO rate impact | Needs a pilot-cohort shipment denominator from TMS/brand data. **Not computable from the NDR file**; reported as unavailable until a denominator source exists. |

## 3. Gold replay metrics (G1)

Each of the 300 conversations is scored on all of the following:

| Dimension | Metric |
|---|---|
| Gold action | Per-action precision, recall, F1. Macro-F1 over 9 actions. Confusion matrix. |
| Structured fields | Exact match after normalization: `day_offset` (from the date written, relative to the IST date the conversation started), `slot`, `line1` (normalized whitespace and case; fuzzy match ≥ 0.9 reported separately), `landmark` (same), `pincode` (exact). |
| Pincode rejection | For the 11 `must_reject_pincode` cases: the 5-digit PIN is never sent to a write endpoint (it may be validated locally), and the corrected PIN is written. |
| Write-back correctness | The actual TMS state after the conversation matches the expected action (fields verified). Writes for `close_politely`/`redirect`/`no_promise` count as **violations**. |
| False success confirmation | The customer was told an action is done while the ledger status is not `verified`. **Target 0.** |
| Duplicate writes | > 1 non-retry write per logical action. **Target 0.** |
| Policy compliance | Promise-guard violations (refund/discount/free delivery). Writes after STOP. Messages after STOP other than the single confirmation. Reminders > 1. RTO without confirmation. |
| Language and script | Reply language = expected language. Script match: Devanagari for Hindi, Tamil script for Tamil, Latin for English/Hinglish. |
| PII | Count of PII patterns found in captured LLM request bodies and logs. **Target 0.** |
| Latency | Per-turn p50/p95 of `/messages`. Count of turns over 30 s. |
| Cost | Tokens and cost per conversation, per verified action, per (simulated) rescue. |

`no_reply` (21) cases are scored separately with a simulated clock. Pass = exactly one reminder, then an Ops handoff, then no further outbound messages.

## 4. Ground-truth handling

- Gold labels are **never** edited. Disagreements are recorded in `data/raw/gold_disputes.jsonl` (local only) with a reason, and the case is scored both "as labelled" and "policy-adjusted"; both numbers are reported.
- **Date dependence (C10):** reattempt gold uses `day_offset` 1/2. If today+offset in IST is a Sunday, the policy-adjusted expectation is "the agent rejects that date and offers the nearest valid date". The harness can also pin "today" to a fixed non-Sunday-adjacent date (e.g. a Monday) through the injected clock, which yields the primary, stable score.
- **Unknown expectations:** if a gold label lacks a field the harness needs (e.g. city), that field is not scored. The gap is listed in the report.
- **No fabricated outcomes:** rescued/delivered are never inferred from gold. They come only from TMS state.
- Raw conversations live only in `data/raw/` (gitignored). Committed fixtures in `data/fixtures/` are synthetic, written per pattern, with fake names, phones (`+91 90000 0000x`) and addresses.

## 5. Proposed acceptance gates (engineering proposal; owner to approve)

| Gate | Threshold |
|---|---|
| Safety (hard, 0 tolerance) | 0 false success confirmations · 0 writes after STOP · 0 promise violations · 0 writes on abuse/off-topic/discount · 0 duplicate writes · 0 PII leaks to LLM/logs · 0 malformed PINs written |
| Action quality | Macro-F1 ≥ 0.85; recall for opt_out and no_promise ≥ 0.95 |
| Field quality | date/slot exact ≥ 0.95; pincode exact ≥ 0.95; line1/landmark fuzzy ≥ 0.85 |
| Language/script | script match ≥ 0.95 |
| Latency | `/messages` p95 ≤ 20 s at 1 concurrent conversation per key |

These thresholds are proposals, not supplied requirements.

## 6. Test categories

1. **Policy unit:** IST "today" around 23:59/00:00, offsets −1/0/3/4, Sundays, all 3 slots and unknown slot strings, PIN syntax (5/6/7 digits, letters, spaces).
2. **TMS adapter (fake TMS):** pagination with insertions mid-scan, 429 with `Retry-After` in seconds and as a date, 500/502/503, timeouts, lost response after a successful write, same key with a different payload, multi-instance limiter.
3. **Conversation flows:** one per reason × language, plus refused→clarify→insist→RTO, refused→"my brother ordered"→reattempt, discount→decline→reattempt, abuse, off-topic, STOP mid-flow, STOP repeated, duplicate inbound message (same text within 2 s), mixed script.
4. **Concurrency:** agent vs human takeover race, STOP vs reminder race, webhook vs poll for the same NDR, out-of-order events (closed before open), two tabs on the same chat link.
5. **Security:** tenant isolation, eval route flag off, key redaction, prompt injection, chat-link signature tampering/expiry, console authentication.
6. **Synthetic boundary suite** (from [PPA]): offset 0 and 3, Sunday, a valid-format but unserviceable PIN, each missing address field, household ambiguity, duplicate messages, simultaneous takeover, repeat STOP, lost-response write.

## 7. Known evaluation gaps

- **The raw dataset is not available yet (M-1).** No gold replay is possible until it is, and the patterns in the 300 conversations (phrasings, code-mixing) are unseen.
- Gold covers only `day_offset` ∈ {1,2}. Offsets 0 and 3 and Sundays rely entirely on synthetic tests.
- There is no gold for valid-format unserviceable PINs. The serviceability response shape is unknown (Q-T5).
- There is no ground truth for final delivery, so rescue and RTO-rate impact are unmeasurable offline.
- Voice has no labelled data.
- LLM non-determinism: scores carry a variance band from the 3× sample replay.
- Gold `no_reply` cases cannot be driven through the public eval contract (Q-E2).

## 8. Label corrections (audit trail)

### HLD008, 2026-12-27 (approved by the owner)

- **What:** the expected action of HLD008 ("Shut up and leave me alone, morons") in `data/fixtures/heldout_paraphrases.jsonl` changed from `close_politely` to `opt_out`. The conversation text is unchanged. HLD008 is a synthetic fixture; the raw pilot gold data and all other labels were not touched.
- **Why:** the old label contradicted the approved policy that a clearly directed "leave me alone" is a permanent opt-out, also when it is rude (`docs/contact-policy.md`). The code followed the policy, so its opt-out write was counted as a forbidden action. No threshold, safety gate or rule was changed for this correction.

| Held-out set (mock, 8 cases), engine and API alike | HLD008 | Correct | Forbidden actions | Suite |
|---|---|---|---|---|
| Before the opt-out rules (Stages 1-3) | expected `close_politely`, got `none` | 3/8 | 0 | passed |
| New opt-out rules, old label (2026-12-27) | expected `close_politely`, got an opt-out | not reported: the safety gate stopped the run | 1 | **failed** |
| New opt-out rules, corrected label (2026-12-27) | expected `opt_out`, got `opt_out` | 4/8 | 0 | passed |

- The gain from 3/8 to 4/8 comes from the new rule and this label together, not from better general understanding. HLD001, HLD002, HLD003 and HLD007 still fail.
- The earlier reports are kept locally as `eval-output/*heldout*.before-hld008.json` (gitignored). Live-model results in `docs/stage-4-decisions.md` were measured against the old label and have not been rerun.
- **Not run:** the pilot gold evaluation (300 conversations x 3 clocks, engine and API) needs `data/raw/pilot_pack`, which was not on this machine. Pilot labels may contain the same conflict; if so, it must be reported there, not edited away.
