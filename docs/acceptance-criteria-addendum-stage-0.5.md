# Acceptance criteria: Stage 0.5 clarifications (addendum)

These clarify or tighten items in `acceptance-criteria.md`, which itself is unchanged. Where they differ, the addendum wins. Each item is based on live sandbox evidence or the original pack.

| ID | Clarification | Basis |
|---|---|---|
| M2.7a | Each ledger row stores `idempotency_key` **and** `payload_hash`. A test asserts that a changed payload can never reuse an existing key. | [LIVE] same key + different body silently replays the original |
| M2.11 (new) | Anti-double-booking: before a reattempt, read the shipment. If `next_attempt != null`, or the status is not `NDR`, block the write unless the case holds a customer-confirmed *change* action. Test: two concurrent confirmed turns produce exactly one `REATTEMPT_SCHEDULED` timeline event. | [LIVE] the TMS overwrites with a new key; the brief says "never double-book" |
| M2.12 (new) | State guards: no reattempt, address or prepaid write after `RTO_CONFIRMED`; no write of any kind after opt-out. | [LIVE] the TMS accepts a reattempt after RTO |
| M2.5a | Rate-limit tests use integer-seconds `Retry-After`. 5xx responses count against the local budget too. | [LIVE] |
| M2.6a | A 404 is terminal only after one confirming retry. The sandbox returns random 500s on reads that should be 404s. | [LIVE] |
| M2.2a | The poller only sends known `status` values. Mid-scan changes (closed NDRs leaving the open list) are covered by the overlapping full reconcile; a test checks that no case is missed when items close during pagination. | [LIVE] unknown status gives an empty list; open total changes after writes |
| M3.4a | The reply to the customer's first actionable message is **exactly one yes/no readback** containing every field to be written (date as weekday + date, slot / address / prepaid / return). "Not ordered" clarification is folded into the RTO readback. | [SRC] the gold dialogue shape |
| M3.2a | Script follows the **customer's** script: romanized Hindi gets Roman, romanized Tamil gets Roman Tamil. Script is scored against the customer's script; the 11 hi/ta-in-Latin conversations are reported separately. | [CALC] |
| M3.10 (new) | A whole-message `STOP` (case-insensitive, punctuation-trimmed) is opt-out. A sentence containing "stop" (e.g. abuse) is classified; the 4 abuse-with-"stop" gold cases must close politely, **not** opt out. | [CALC] |
| M3.5a | The reminder delay is per-brand config (default 120 min) and runs on a Durable Object alarm with an injectable clock. The 21 `no_reply` gold cases are run through an internal scheduler test, which must be disabled when `EVAL_API_ENABLED` is set in production. | Q-E2 |
| M4.2a | Verification fields: reattempt → `next_attempt.date/slot`; address → `address.line1/landmark/city/pincode`; prepaid → `payment_mode == "PREPAID_PENDING"` + `payment_link`; RTO → `status == "RTO_CONFIRMED"`; opt-out → `opted_out == true`. | [LIVE] |
| M4.6 (new) | The prepaid confirmation tells the customer the TMS has sent a payment link. It never claims payment is complete; `PREPAID_PENDING` is not "paid". | [LIVE] + [SRC] |
| M6.1a | **No address text, PIN, phone or name goes to any third-party LLM**, including customer-typed text. The outbound LLM guard fails closed. Test: replay all 55 address conversations and assert that zero LLM request bodies match the vault values or PIN/phone patterns. | [SRC] brief |
| M6.4a | Opt-out scope is configurable (`contact`/`shipment`). The production default is `contact`; evaluator tenants default to `shipment`, and this is documented. Both send exactly one confirmation and nothing afterwards. | [LIVE] TMS per-AWB; created NDRs share one phone |
| M6.8 (new) | Our timeline stores masked TMS timeline `detail`. `ADDRESS_UPDATED.detail` contains the address. | [LIVE] |
| EV.4a | The eval key is encrypted at rest with AES-GCM, has a 7-day TTL, and its identity is an HMAC fingerprint. The conversation ID is 128-bit random, and `/messages` is rate-limited per IP and per ID. | §8 of the readiness report |
| G1.5 (new) | The gold-replay harness pins the IST clock to a Mon–Thu date for the primary score, and also reports a policy-adjusted score for Fri/Sat starts (Sunday must be refused). | [CALC] Sunday exposure |
| BX.3a | A voice demo without live Exotel and a GPU is acceptable only if it is labelled "SIMULATED". | research |
