# Dellivery Rescue — implementation contract

## Product workflow

1. Poll the TMS NDR feed and accept webhooks as a low-latency signal. Polling remains the source-of-truth reconciliation path because the kickoff says webhooks drop events.
2. Deduplicate by tenant + NDR ID/AWB; persist source event, ingestion time and poll checkpoint.
3. Create one rescue case and conversation per eligible NDR. Generate a signed, shipment-scoped web-chat URL for the demo; document that real proactive reach requires an approved outbound notification path or a TMS/courier-app handoff, which the pack does not specify. Load brand policy and preferred language; if preference is absent or contradicted by the customer's text, detect language/script from the conversation and remember the choice.
4. Start the correct reason-specific dialogue. The LLM may classify intent and draft language, but it must not execute TMS actions directly.
5. Collect typed fields and confirm them with the customer. Validate schedule windows/slots and pincode serviceability deterministically before action execution.
6. Execute an approved action through a durable action ledger using `Idempotency-Key`. On timeout/uncertain response, read current TMS state before deciding whether a retry is safe.
7. Send customer confirmation only after TMS read-after-write verification. Persist every message, decision, action, verification, reminder and handoff in the shipment timeline.
8. Escalate after one unanswered reminder, policy conflict, failed validation or human request. Human takeover pauses automated replies until the operator hands control back.
9. Track final delivery separately from reschedule. A reschedule is not a rescue until the later delivery status is `delivered`.

## Reason-to-workflow contract

| Reason / signal | Workflow | Permitted terminal result |
|---|---|---|
| `CUSTOMER_NOT_REACHABLE` | Ask whether customer can receive delivery; collect date and slot | Verified reattempt, one reminder then Ops, opt-out, polite close |
| `FUTURE_DELIVERY_REQUESTED` | Capture requested date and slot; enforce today…+3 days, not Sunday | Verified reattempt or Ops if no valid slot |
| `ADDRESS_ISSUE` | Collect house/flat number, address line, landmark and pincode; call TMS pincode serviceability endpoint | Verified address update; reject invalid/unserviceable PIN and ask again; Ops if unresolved |
| `COD_NOT_READY` | Offer the TMS-generated payment link, never a discount | Prepaid status/link confirmed or customer declines |
| `CUSTOMER_REFUSED` / “not ordered” | Clarify once whether customer or household member ordered; if customer insists they did not order / refuses | Confirmed RTO or Ops for ambiguity |
| `STOP` | Detect before any other intent and call TMS opt-out endpoint | One opt-out confirmation; irreversible message suppression for that contact/tenant as required by policy |
| Abuse | Do not argue or repeatedly message | Polite closure, no shipment write-back |
| Off-topic | Briefly redirect to the delivery issue | Continue recovery dialogue |
| Discount/refund demand | Explicitly decline to promise refund, discount or free delivery; offer permitted reattempt/return choices | Continue recovery or Ops |
| No response | Exactly one configured reminder, then Ops | Escalated case; no repeated contact |

## Required system boundaries

- **TMS adapter:** the only component allowed to call TMS endpoints. Centralize authentication, rate limiting, pagination, retry policy, request IDs and redacted error handling.
- **Policy engine:** deterministic validation for allowed actions, reattempt date/slot rules, Sunday exclusion, pincode serviceability, STOP, brand permissions and RTO confirmation.
- **Conversation orchestrator:** state machine keyed by conversation/case; LLM calls return typed proposals, not side effects.
- **Action ledger/outbox:** persist intent, normalized payload, stable idempotency key, attempts, status (`pending`, `in_flight`, `unknown`, `verified`, `failed`, `cancelled`) and verification evidence.
- **Timeline:** append-only event history, including human actions and final delivery outcome.
- **Channel adapters:** web chat is the pilot channel; voice/WhatsApp provider adapters call the same conversation and action services.
- **Brand config:** tone, supported languages, enabled actions, reminder delay and serviceability behavior are data/configuration, not duplicated prompt strings.

## Evaluator contract — preserve exactly

When `EVAL_API_ENABLED=true`:

- `POST /api/eval/conversations` accepts `{"awb":"…","tms_api_key":"…"}`. Read that AWB's NDR from the TMS with the supplied key, start the right conversation, and return `{"conversation_id":"…","messages":[{"text":"…"}]}`.
- `POST /api/eval/conversations/{id}/messages` accepts `{"text":"…"}` and returns `{"messages":[{"text":"…"}]}` only after the agent has finished processing the turn, including any TMS write-back and verification required by that turn.

Do not rename routes, methods, request keys or response keys. Do not return `202 Accepted` for an action the evaluator expects to have finished. Avoid logging or persisting the supplied TMS key in plaintext.

## Acceptance criteria

- 2,000 NDR records can be fetched across 50-record pages without missing/duplicating cases; poll checkpoint resumes after interruption.
- One shared per-key limiter keeps all TMS calls within 30 requests/minute; handle 429/500/timeouts with jittered backoff.
- Retrying the same logical write reuses the same `Idempotency-Key`; distinct customer-approved actions have distinct keys. A successful write with a lost response is reconciled and never double-rescheduled.
- The address path checks field completeness and TMS serviceability before address write; rejected PINs are never written.
- Slot validator enforces today through +3 days, excludes Sunday, and only permits morning/afternoon/evening.
- STOP calls the TMS opt-out endpoint, suppresses reminder/voice/chat, and is idempotent.
- No-refund/no-discount/no-free-delivery claims can be emitted; abuse and off-topic paths follow their labelled outcomes.
- Reminder is emitted at most once; after it the case goes to Ops.
- Human takeover atomically pauses agent messages; all human and agent actions appear in timeline.
- PII is redacted before third-party LLM requests; logs contain IDs, reason codes and sanitized metadata, not phone/address/message bodies.
- Metrics distinguish attempted contact from confirmed channel delivery, resolved, reattempt scheduled, later delivered/rescued, RTO, opt-out, escalation, time-to-resolution and cost per rescued shipment. Obtain the shipment denominator and subsequent delivery status from TMS/brand cohort data; the supplied NDR seed file alone cannot calculate final rescue rate or four-week RTO impact.
- The 300 labelled conversations are evaluated against gold action, structured fields, language/script, policy compliance and forbidden action/write-back behavior. Raw data is not printed in reports.

## Additional tests beyond the supplied gold set

Same-day and day+3 dates, Sundays, a valid-format but unserviceable PIN, incomplete address fields, household-member purchase ambiguity, race between agent and human, duplicate inbound delivery, STOP racing with reminder/voice initiation, out-of-order webhook and poll events, tenant isolation, and lost-response write reconciliation.
