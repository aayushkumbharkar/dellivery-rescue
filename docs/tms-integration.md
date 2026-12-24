# Dellivery TMS Integration Contract

Status: Based on the TMS API documentation supplied for the Dellivery NDR Rescue build.

## 1. Authentication and environment

- All authenticated TMS requests use `Authorization: Bearer <key>`.
- Create a sandbox key with `POST /v1/sandbox/tenants` and JSON body `{"name":"<tenant-name>"}`.
- Store the key only in a deployment secret or local `.env` file. Never commit it, return it to the browser, or include it in logs, traces, prompts, screenshots, or evaluation reports.
- Use a separate key per environment/tenant where available. Rate-limit state is scoped to the API key.
- Base URL is supplied through `TMS_BASE_URL`; do not hardcode it in application logic.

## 2. Documented endpoints

| Method | Path | Purpose | Required behavior |
|---|---|---|---|
| GET | `/v1/ndr?status=open&page=1&per_page=50` | List open NDRs | Iterate pages until `next_page` is `null`; persist progress and deduplicate events. |
| GET | `/v1/ndr?status=closed&page=1&per_page=50` | List closed NDRs | Use for reconciliation and final outcome tracking. |
| GET | `/v1/ndr?awb=<awb>` | Read NDR for one AWB | URL-encode AWB; use to start evaluator conversations and inspect case eligibility. |
| GET | `/v1/shipments/{awb}` | Read shipment status and timeline | Primary read-after-write reconciliation endpoint. |
| POST | `/v1/shipments/{awb}/reattempt` | Schedule reattempt | Body: `{"date":"YYYY-MM-DD","slot":"morning|afternoon|evening","note":"..."}`; send stable `Idempotency-Key`. |
| POST | `/v1/shipments/{awb}/address` | Update delivery address | Body: `{"line1":"...","landmark":"...","city":"...","pincode":"..."}`; validate serviceability first; stable key. |
| POST | `/v1/shipments/{awb}/payment-mode` | Change COD to prepaid | Body: `{"mode":"prepaid"}`; require explicit customer consent; stable key. |
| POST | `/v1/shipments/{awb}/rto` | Confirm return to origin | Body: `{"reason":"..."}`; require explicit confirmation or a permitted policy decision; stable key. |
| POST | `/v1/shipments/{awb}/opt-out` | Record customer opt-out | Body: `{}`; persist local opt-out before calling TMS; stable key. |
| GET | `/v1/pincodes/{pincode}` | Check delivery serviceability | Validate six-digit format locally, then use the TMS result as the serviceability source of truth. |
| POST | `/v1/webhooks` | Register NDR webhook | Body: `{"url":"https://..."}`; register only the deployed HTTPS endpoint. |
| POST | `/v1/sandbox/ndr` | Create test NDR | Body: `{"reason_code":"...","language":"...","customer_name":"..."}`; sandbox/test use only. |

All writes accept an `Idempotency-Key` header. API limit is 30 requests/minute/key. A 429 includes `Retry-After`; transient 5xx responses should be retried.

## 3. Shared rate limiting

Every request consumes the same per-key budget, including list pagination, NDR lookups, shipment reads, pincode checks, writes and read-after-write verification.

- Enforce a shared limiter across all Worker instances; an in-memory per-isolate counter is not sufficient.
- Set an operating target below the hard limit (initially 24 requests/minute/key) to leave headroom for reconciliation and evaluator traffic.
- On 429, parse `Retry-After` and pause the key's request queue for the required duration. Do not retry earlier.
- Queue or defer non-urgent polling when interactive customer actions need the budget.
- Record rate-limit wait time and 429 counts without recording the API key.

## 4. Retry and uncertain-write protocol

### Reads

Retry network errors, timeouts and 5xx responses with bounded exponential backoff and jitter. Respect `Retry-After` on 429. Do not automatically retry ordinary 4xx responses.

### Writes

1. Validate the action and customer consent.
2. Persist an action-ledger row before the network request, including canonical payload, shipment/case ID, action type, stable idempotency key and status `pending`.
3. Derive one idempotency key per logical action, for example `ndr:<case-id>:<action-type>:<action-version>`. Never generate a new key for an HTTP retry of the same logical action.
4. Send the request with that key and persist the attempt metadata.
5. On a clear success response, read the shipment and verify the intended state/timeline effect before telling the customer it is complete.
6. On timeout, connection reset, or ambiguous 5xx, mark the action `unknown`; read the shipment and reconcile against the intended action.
7. If the desired effect is already visible, mark `verified` and do not write again.
8. If the desired effect is definitely absent, retry the exact same request with the exact same idempotency key, subject to the retry budget and rate limiter.
9. If the read is inconclusive or retries are exhausted, mark `needs_human_review`; do not claim success and do not create a replacement key.

The TMS guarantees acceptance of an idempotency header, but the supplied documentation does not state its retention period or conflict semantics. Confirm these in sandbox tests. The application must also enforce its own unique constraint on logical action identity.

## 5. Action-specific validation and verification

### Reattempt

- Parse and validate the date as a calendar date in `Asia/Kolkata`, not UTC or the server's local timezone.
- Allowed range is inclusive: today through today + 3 calendar days.
- Sunday is forbidden.
- Slot must be exactly `morning`, `afternoon`, or `evening`.
- Ask the customer to choose/confirm a slot before submission.
- After write, inspect shipment status/timeline and verify matching date and slot before customer confirmation.

### Address update

- Collect all four required fields: `line1`, `landmark`, `city`, `pincode`.
- Validate PIN syntax as six digits, then call `GET /v1/pincodes/{pincode}`.
- Only proceed when the TMS response explicitly indicates serviceability. Unknown/error response means no write and a retry or Ops review.
- Read shipment after write and compare the persisted address fields before confirmation.

### Prepaid conversion

- Require explicit affirmative consent to switch payment mode.
- Call only the documented payment-mode endpoint with `{"mode":"prepaid"}`.
- Do not promise a payment link or claim a payment was completed unless the sandbox response or another documented API confirms that capability. The supplied API list does not specify a payment-link endpoint.
- Verify the payment mode from shipment state/timeline before confirming the switch.

### RTO

- Require a clear customer decision or an authorized operational rule.
- Persist the reason and confirmation evidence.
- Verify shipment status/timeline after the write.

### STOP / opt-out

- Persist a local, tenant-scoped suppression record immediately and prevent any further outbound chat, reminder or voice contact.
- Then send the TMS opt-out write with a stable idempotency key.
- If TMS is unavailable, local suppression remains effective and the TMS sync is retried/reconciled. Do not resume contact because the TMS call failed.

## 6. Ingestion: webhook plus polling fallback

- Register the deployed HTTPS webhook with `POST /v1/webhooks`.
- Treat webhook deliveries as at-least-once: deduplicate before creating a case. The supplied docs do not state an event ID or signature format; inspect actual events before selecting the final event-key and authentication strategy.
- Keep a scheduled poll of open NDRs because kickoff notes say webhooks can be dropped.
- Poll all pages using `next_page` until `null`; save page/checkpoint state only after durable processing.
- Reconcile closed NDRs and shipment timelines so final delivery outcomes can be measured.
- Use overlapping polls and database uniqueness constraints to tolerate events arriving during pagination.

## 7. Evaluator endpoint integration

`POST /api/eval/conversations` must:

1. Accept exactly `awb` and `tms_api_key` in the documented request body.
2. Use that key for the TMS read, under the same rate limiter and secret-handling rules.
3. Read the NDR for the AWB, create or resume the correct conversation, and return `{"conversation_id":"...","messages":[{"text":"..."}]}`.

`POST /api/eval/conversations/{id}/messages` must:

1. Accept `{"text":"..."}`.
2. Load durable conversation state and process the customer turn.
3. Complete required validation and TMS write/reconciliation synchronously before returning.
4. Return `{"messages":[{"text":"..."}]}` only after the action reaches a verified or honest terminal state such as human review. Never return a success message for an unknown/unverified action.

Enable these routes only when the deployment environment flag is enabled. Preserve route paths, methods, request fields and response shapes exactly.

## 8. Contract gaps to verify in a live sandbox

The supplied summary documents routes and request bodies but not response JSON schemas. Before finalizing runtime validators, capture sanitized responses for:

- tenant creation and key provisioning;
- open/closed NDR list, including `next_page` and individual NDR lookup;
- shipment read, status and timeline event schema;
- reattempt/address/payment-mode/RTO/opt-out writes;
- pincode serviceability;
- webhook delivery payload, retry behavior and signature/authentication;
- sandbox NDR creation;
- idempotency-key replay, payload conflict and retention behavior;
- 429 `Retry-After` format and representative 5xx failure behavior.

Do not invent undocumented fields. Keep response parsers tolerant at the transport boundary, normalize into internal typed domain objects, and fail closed when a safety-critical field is absent.

## 9. Required integration tests

- Bearer auth is attached to every protected request and the key never appears in logs.
- Pagination follows `next_page` until `null`, with no duplicate case creation.
- Concurrent polling and webhooks for the same event create one case.
- A shared rate limiter keeps aggregate traffic below 30/minute/key across instances.
- 429 honors `Retry-After`; 5xx/network failures use bounded retry/backoff.
- A write that succeeds but loses its response does not double-reschedule.
- Replaying the same logical action reuses the same idempotency key; a different action receives a different key.
- Reattempt rejects dates before today, after today + 3 days, Sundays and unknown slots, using IST calendar boundaries.
- Address writes are blocked for invalid PIN syntax, unserviceable PINs and unknown serviceability.
- Opt-out blocks local outbound messages immediately even when the TMS is temporarily unavailable.
- Evaluator routes preserve exact schemas and await action completion/reconciliation.
