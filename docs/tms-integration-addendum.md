# TMS integration addendum (Stage 1)

This adds to `tms-integration.md`, which is an original supplied document and is **not modified**. Everything here was observed live in Stage 0.5 (`tms-sandbox-verification.md`). Nothing is invented. Stage 1 made no further calls to the sandbox.

## Verified field: `payment_link`

- **Where.** Returned by `POST /v1/shipments/{awb}/payment-mode` with `{"mode":"prepaid"}` in the write snapshot, and present afterwards on `GET /v1/shipments/{awb}`. In the shipment schema it is optional: absent before any payment-mode write.
- **Observed value shape.** `https://pay.dellivery.example/<AWB>`. The timeline records `PAYMENT_LINK_SENT` with the link as `detail`.
- **Rule.** The application never constructs, guesses or reformats a payment link.
  - The customer message renders only the value returned by the TMS (`ExecuteResult.paymentLink`).
  - If the TMS returns none, the message says the link will be sent separately.
  - Code: `src/domain/ledger/executor.ts` (`effectPresent` requires a non-empty link), `src/domain/conversation/templates.ts` (`donePrepaid`).

## Observed wire contracts as typed in code

All are in `src/shared/contracts/tms.ts` (zod). Unknown fields are stripped and safety-critical fields are required.

| Contract | Observed shape |
|---|---|
| NDR page | `{data[], page, per_page (cap 50), total, next_page: int \| null}`; `?awb=` adds `status: open \| closed` per event |
| Shipment | `{awb, brand, status, payment_mode, cod_amount, address{line1, city, pincode, landmark?}, next_attempt{date,slot} \| null, opted_out, timeline[{at,event,detail}], payment_link?}` |
| Write response | `{awb, status, next_attempt, address, payment_mode, payment_link, opted_out}` |
| Pincode | `{pincode, valid, serviceable}` |
| Error | `{error:{code, message}}` |

- **Known statuses:** `NDR`, `REATTEMPT_SCHEDULED`, `RTO_CONFIRMED`.
- **Known payment modes:** `COD`, `PREPAID_PENDING`.
- **Known timeline events:** `DELIVERY_FAILED`, `REATTEMPT_SCHEDULED`, `ADDRESS_UPDATED`, `PAYMENT_LINK_SENT`, `RTO_CONFIRMED`, `CUSTOMER_OPTED_OUT`.
- `ADDRESS_UPDATED.detail` contains line1 + pincode. **It is PII and is never logged.**

## Dangerous live semantics and the local control for each

| Live behaviour | Local control |
|---|---|
| Same `Idempotency-Key` + different body → silent replay of the **original** (`Idempotent-Replay: true`) | Key bound to the canonical payload hash; a conflict is rejected before the call; D1 makes the binding immutable |
| A new key overwrites an existing reattempt | One active reattempt per AWB; an existing booking goes to human review |
| Reattempt after RTO is accepted | No shipment mutation after a verified RTO (app guard + D1 triggers) |
| Writes after opt-out → 409 `OPTED_OUT` | Refused locally first |
| Key is optional | Always sent, derived per logical action, reused on every retry |
| About 9% random 500s on reads; the 31st request in the window → 429 with integer `Retry-After`; 5xx count toward the budget | Bounded read retries; shared per-key budget in `TmsKeyGate` (24/min); 429 pauses every caller of the key |

## Webhooks

`POST /v1/webhooks` accepted any body with no validation. Payload and authentication are unknown (Q-T7 open). The Stage 0.5 tenant now holds **placeholder registrations**, so webhook tests in later stages must use a **clean sandbox tenant**, created with owner approval at that stage.

## Fake TMS

`test/support/fake-tms.ts` reproduces the semantics above, including the dangerous ones, plus fault injection (timeout before or after apply, 5xx, 429, read errors). All executor and engine tests run against it.
