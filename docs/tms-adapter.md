# TMS adapter (Stage 2)

This is the only code that talks to the Dellivery TMS. It covers transport, parsing, error classification, rate limiting, the write protocol and the webhook receiver. Observed TMS behaviour comes from `docs/tms-sandbox-verification.md`; this document describes how the adapter responds to it.

## 1. Modules

| Module | Role |
|---|---|
| `src/tms/port.ts` | `TmsPort` (reads and writes the executor needs) and `TmsClient` (polling, lookup, webhooks, sandbox). Typed outcomes. |
| `src/tms/http-client.ts` | `HttpTmsClient`: Fetch only (Workers and Node), Bearer auth, timeouts, retries, parsing. |
| `src/tms/rate-gate.ts` | `RateGate` interface, `stage2LimiterConfig(20)`, `InMemoryRateGate` (unit tests and Node only), `RateGateDeferred`. |
| `src/domain/ratelimit/slot-limiter.ts` | Exact sliding-window limiter with priority shares and a 429 pause. |
| `src/worker/durable/tms-key-gate.ts` | `TmsKeyGate` DO: one per key fingerprint; `reserve`, `pause`, `getStats`. |
| `src/worker/tms/durable-rate-gate.ts` | `DurableRateGate` plus `keyGateStub(ns, hmacKey, apiKey)`. |
| `src/worker/tms/client-factory.ts` | Builds clients from the encrypted credential store; `ensureDeploymentTenant`. |
| `src/domain/ledger/executor.ts` | `ActionExecutor`: the only path to TMS writes. |
| `src/worker/db/d1-action-ledger.ts` | Durable ledger (D1). |
| `src/worker/db/tms-credential-store.ts` | Encrypted bearer keys. |
| `src/worker/routes/webhooks.ts` | Webhook receiver. |

## 2. Routes

| Operation | Method and path | Client method | Retries |
|---|---|---|---|
| NDR list | `GET /v1/ndr?status={open\|closed}&page=N&per_page=50` | `listNdr` | GET policy |
| NDR lookup | `GET /v1/ndr?awb=…` | `lookupNdr` (empty → `null`, adds `status`) | GET policy |
| Shipment | `GET /v1/shipments/{awb}` | `getShipment` (404 → `not_found`) | GET policy |
| Pincode | `GET /v1/pincodes/{p}` | `getPincode` (non-digit → local 400, no request) | GET policy |
| Reattempt | `POST /v1/shipments/{awb}/reattempt` | `write("reattempt", …)` | never |
| Address | `POST …/address` | `write("address_update", …)` | never |
| Payment mode | `POST …/payment-mode` | `write("payment_mode", …)` | never |
| RTO | `POST …/rto` | `write("rto", …)` | never |
| Opt-out | `POST …/opt-out` | `write("opt_out", …)` | never |
| Webhook registration | `POST /v1/webhooks` | `registerWebhook` (guarded; see §6) | never |
| Sandbox NDR | `POST /v1/sandbox/ndr` | `createSandboxNdr` | never |

How requests are built:
- AWBs and pincodes in paths use `encodeURIComponent`. Query strings use `URLSearchParams`.
- `Authorization: Bearer <key>` is the only place the key appears.
- Writes always carry `Idempotency-Key`. The client throws if it is empty: the TMS treats the key as optional, but we never do.

## 3. Parsing (tolerant transport, strict normalization)

- Unknown fields are stripped by zod at the boundary.
- **Fail closed** when a safety-critical field is missing:
  - shipment: `awb`, `status`, `opted_out`, `address`, `next_attempt`, `timeline` → `invalid_response`;
  - write response: `opted_out`, `payment_link` (nullable), `status` → `uncertain(invalid_response)`, never `ok`;
  - list envelope: `data`, `page`, `per_page`, `total`, `next_page` → `invalid_response` (pagination cannot be trusted).
- List **items** are validated one by one. Bad items are counted (`invalidRecords`) and skipped; good items on the same page are kept. `items[]` (the line items) are not safety-critical and default to `[]`.
- `payment_link` is passed through exactly as returned and never manufactured.

## 4. Outcomes and diagnostics

`ReadOutcome` is one of `ok`, `not_found`, `rejected(status, code)`, `rate_limited(retryAfterSeconds)`, `error(retryable, status, code)` or `invalid_response`.

`WriteOutcome` is one of `ok(response, replayed)`, `rejected`, `rate_limited` or `uncertain(timeout|server_error|network|invalid_response)`.

Every outcome carries `diag = {op, attempts, status, code, latencyMs, retryAfterSeconds, rateWaitMs}`. That is the operation name, counts, the TMS error **code** and timings. It never includes paths, AWBs, bodies, error messages or the key. Logs (`tms_request`) carry the same fields. `TmsMetrics` keeps counters only.

## 5. Retries and the write protocol

**GET:**
1. Network errors, timeouts (10 s, `AbortController`) and 5xx: up to 4 attempts with full-jitter exponential backoff (`random × min(4 s, 250 ms × 2^(n−1))`).
2. 429: `gate.pause(Retry-After)` for **every** caller of the key. If Retry-After ≤ 60 s, retry up to 2 times; otherwise return `rate_limited`.
3. 4xx other than 404 and 429: no retry.
4. Every attempt, retries included, acquires a new gate slot.

**POST** (`ActionExecutor`), in order:
1. Validate.
2. Compute the canonical payload hash and the stable key (`dr1-…`, derived from the logical action).
3. **Claim**: insert the ledger row (unique indexes decide; key↔hash binding checked first).
4. Fresh read and guards.
5. Send once.
6. If the outcome is `uncertain`, mark `unknown` and **read**:
   - effect present → `verified`;
   - effect definitely absent → resend the **same payload with the same key** (at most 3 attempts in total);
   - unreadable or exhausted → `needs_human_review`.
7. `ok` → verify on a fresh read → `verified` or `needs_human_review(VERIFICATION_MISMATCH)`.

A timeout never mints a new key. A crashed worker leaves a row with an expired lease. Cron calls `findStale` and then `recover`; `claimStale` is a single conditional UPDATE, so only one recoverer proceeds, and it reads before anything else.

## 6. Shared rate limit

- **Identity:** `idFromName("tms-key:" + HMAC(IDENTITY_HMAC_KEY, "tms_key:v1|" + key))`. The raw key never reaches the DO, its ID or its storage.
- **Policy** (`stage2LimiterConfig(20)`): limit 20 per 60 s; background ≤ 15; interactive ≤ 18; a hard total of 20.
- **Exactness:** a slot at t is granted only if every window [s, s+60 s) containing t has room, both in total and for that priority. Proved by construction. It is also checked by randomized property tests (unit) and by parallel `Promise.all` reservations against the real DO (workerd).
- **429:** `pause(retryAfter)` moves `pausedUntil`, and no slot is granted before it.
- **Deferral:** `reserve(…, maxWaitMs)` books nothing when the slot is too far away.
- **Stats** (`getStats`): granted and deferred per priority, total and maximum wait, pauses, last Retry-After, pausedUntil. Counters only.

## 7. Webhooks

The TMS documents only an `ndr.created` event and **no signature**. Stage 0.5 showed it accepts any registration body. We do not invent a signature header. The safest available design:

1. **Unguessable URL:** `POST /api/webhooks/tms/{tenantId}/{token}`, with `token = HMAC(WEBHOOK_SECRET, "tms_webhook:v1|" + tenantId)`, compared in constant time. A wrong token, unknown tenant or unset secret all return 404.
2. **Untrusted payload:** only an AWB-shaped string is taken from a few known places (`awb`, `data.awb`, `ndr.awb`, `payload.awb`, `shipment.awb`). Everything else is ignored.
3. **Re-read:** `GET /v1/ndr?awb=` at background priority, then ingestion through the same deduping path as the poller. A forged body can at most cause one rate-limited read of a real AWB, and the TMS's answer is what gets stored.
4. **No raw bodies stored:** `webhook_events` keeps SHA-256, byte length, AWB, outcome and detail code.
5. **Duplicates** (same body hash within 10 min) skip the re-read. **Out-of-order** delivery is harmless because the re-read is the current truth (a late "created" for a closed NDR is stored as closed).
6. The response is always `202 {"accepted":true}`, so it cannot be used to probe which AWBs exist. Bodies over 64 KiB get 413.

**Registration is not done in Stage 2.**
- `registerWebhook` refuses empty, invalid, non-HTTPS, placeholder, localhost, internal and IP-literal URLs, and any host not on an explicit allow-list (empty by default). It makes no request in those cases.
- Registration needs a deployed HTTPS endpoint and owner approval, and should use the new isolated tenant (`t0f85c1bb`), not `t11ca2600` (placeholder registrations).

## 8. Credentials

- `tms_credentials` holds the AES-256-GCM `v1.<iv>.<ct>` envelope with a fresh 96-bit nonce, plus `key_version`.
- AAD is `tms_credential:v1:{tenant}:{fingerprint}:k{version}`, so a row cannot be moved to another tenant or relabelled.
- The key comes **only** from the `CREDENTIAL_ENCRYPTION_KEY` secret. Rotation uses `CREDENTIAL_KEY_VERSION` plus `CREDENTIAL_ENCRYPTION_KEY_PREVIOUS` and `reencryptPrevious()`.
- A missing secret raises `MissingSecretError(name)`; nothing is ever generated at runtime.
- Errors (`KeyVersionUnavailableError`, `CredentialDecryptError`) carry names, versions and ids only.
- Decryption happens only server-side. The key never reaches the frontend, logs, prompts or error messages.
