# TMS API contract — pending sandbox docs

## Confirmed by the kickoff transcript and brief

- NDR feed supports polling and is paginated, 50 records per page.
- A webhook exists but may drop events; polling must continue for reconciliation.
- Rate limit: 30 requests/minute per API key.
- Intermittent HTTP 500 responses occur.
- TMS deduplicates writes when `Idempotency-Key` is supplied; without it, it does not.
- A pincode endpoint exists and must be used before writing a corrected address.
- TMS can generate/send a payment link for COD-to-prepaid conversion.
- An opt-out endpoint must be called when the customer says STOP.

## Still unverified — do not invent route names or schemas

1. Exact NDR list path, cursor/page parameters, page size behavior, sort order and incremental filters.
2. Webhook path, signature verification, retry semantics and event IDs.
3. Shipment detail/read endpoint and fields that prove a reschedule/address/payment/RTO action persisted.
4. Exact write endpoints and required payloads for reattempt, address update, prepaid conversion and RTO confirmation.
5. Whether `Idempotency-Key` is supported on every write route, key retention duration, and behavior for same key/different payload.
6. Pincode lookup request/response schema and distinction between malformed and unserviceable PINs.
7. Opt-out scope (phone, AWB, brand, tenant), response semantics and read endpoint.
8. Payment-link generation endpoint and how payment completion is represented in TMS.
9. Shipment delivery-status endpoint/webhook for measuring actual rescued deliveries.
10. Error response schema, `Retry-After` behavior, authentication headers and timeout expectations.

The supplied docs host could not be fetched from this environment because DNS resolution failed. The exact docs page or OpenAPI JSON must be supplied/read before the TMS adapter is implemented. A sandbox API key should be kept in the developer's local environment, not in Git or chat.
