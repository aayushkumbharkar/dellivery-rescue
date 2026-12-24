# TMS sandbox verification (Stage 0.5, live, 2026-12-23 08:43–09:10 UTC)

Base URL `https://d2fx6o52qv8n2b.cloudfront.net`, served through CloudFront.

All tests ran against **one isolated tenant**, `t11ca2600`, created for this project. The key is kept in `.dev.vars`; it has not been printed, logged or committed, and a file scan finds it nowhere else.

Pacing: the probe spaced requests ≥ 3.2 s apart (≤ 19/min). The only exception was a deliberate 429 test at the end. Raw responses are kept in `data/raw/tms_captures/` (gitignored, 127 files), because they contain seeded customer fields. Tool: `scripts/audit/tms_probe.py`.

Labels: **[LIVE]** observed · **[DOC]** stated in the docs page only · **[UNK]** unknown.

## 1. Documentation
- `GET /` returns a 1,034-byte `text/plain` page. It matches `docs/tms-integration.md` route for route, and adds one fact: webhooks "receive `ndr.created` events".
- There is no OpenAPI or Swagger file. `/openapi.json`, `/openapi.yaml`, `/swagger.json` and `/v1` all return `401 UNAUTHORIZED`; `/docs` returns the same text page.
- `GET /health` returns `{"ok":true}` without auth.
- **Conflict C2 resolved:** `docs/tms-integration.md` faithfully reflects the live docs page.

## 2. Common behavior [LIVE]
| Aspect | Observed |
|---|---|
| Auth | No or invalid Bearer → `401 {"error":{"code":"UNAUTHORIZED","message":"Missing or invalid API key"}}` |
| Error shape | Always `{"error":{"code":STRING,"message":STRING}}`. Codes seen: `UNAUTHORIZED, NOT_FOUND, INTERNAL, RATE_LIMITED, BAD_DATE, BAD_SLOT, BAD_PINCODE, NOT_SERVICEABLE, BAD_MODE, OPTED_OUT` |
| Flakiness | Random fast `500 {"code":"INTERNAL","message":"Upstream timeout"}` on reads, typically 30–80 ms. About 9 of ~100 non-burst calls. Every retry succeeded. Not seen on a write in this sample, but must be assumed possible. |
| Latency | 30–550 ms per call |
| Rate-limit headers | None on successful responses. No `X-RateLimit-*` headers. |
| 429 | The 31st request inside a burst (1.5 s) got `429 {"code":"RATE_LIMITED","message":"Too many requests"}` with `Retry-After: 44` (integer seconds). **500s counted toward the 30** (28×200 + 2×500, then 429). Retrying halfway through the wait gave another 429 with `Retry-After: 22` (the timer counts down). One request after `Retry-After + 1 s` returned 200. Consistent with a fixed 60 s window; the window type is not proven [UNK]. |
| Idempotency response header | Replays carry `Idempotent-Replay: true` |
| Request IDs | None returned |

## 3. Routes tested

### 3.1 NDR list `GET /v1/ndr?status=open|closed&page=&per_page=`
- 200 `{"data":[NDR…], "page":int, "per_page":int, "total":int, "next_page":int|null}`
- NDR object: `{ndr_id, awb, brand, reason_code, courier_remark, attempt_no, attempted_at (ISO UTC Z), payment_mode, cod_amount, customer{name, phone, preferred_language|null}, address{line1, city, pincode}, items[{sku,name,qty}]}`. List items have **no `status` field**.
- **Full pagination verified:** 40 pages, 2,000 items, 2,000 unique AWBs and NDR IDs. `next_page` is an int, then `null` on page 40. 5 random 500s during the walk; retrying the same page worked.
- Edge cases:
  - `per_page=200` is silently capped to 50.
  - With no paging params the defaults are page 1 and 50.
  - `page=999` returns empty data with `next_page:null`.
  - `status=bogus` returns 200 with empty data and total 0. **There is no validation**, so the client must use only known values.
  - `status=closed` lists NDRs closed by our writes.
  - Open `total` went 2000 → 2003 after creating 6 and closing 3.
- Ordering: seed order, starting with `NDR11CA00001`, not sorted by `attempted_at`. Whether newly created NDRs append at the end is plausible but **not proven** [UNK].

### 3.2 Single NDR `GET /v1/ndr?awb=`
- Same envelope, `per_page:1`, one NDR **plus `status: "open"|"closed"`**.
- An unknown AWB returns 200 with empty data, not a 404.

### 3.3 Shipment `GET /v1/shipments/{awb}`
- 200 `{awb, brand, status, payment_mode, cod_amount, address{line1, city, pincode, landmark?}, next_attempt:{date,slot}|null, opted_out:bool, timeline:[{at, event, detail}], payment_link?}`
- Statuses seen: `NDR`, `REATTEMPT_SCHEDULED`, `RTO_CONFIRMED`.
- `payment_mode` values seen: `COD`, `PREPAID_PENDING`.
- Timeline events seen: `DELIVERY_FAILED` (detail = reason code), `REATTEMPT_SCHEDULED` (detail "YYYY-MM-DD slot: note"), `ADDRESS_UPDATED` (**detail contains line1 + pincode, which is PII**), `PAYMENT_LINK_SENT` (detail = link URL), `RTO_CONFIRMED` (detail = reason), `CUSTOMER_OPTED_OUT` (detail "").
- Unknown AWB → `404 NOT_FOUND "No such shipment"`. The very first try returned a random 500.
- AWBs are case-sensitive (lowercase → 404).
- **No `DELIVERED` status or event was observed.** The scheduled dates are still in the future; recheck after 2026-12-24 [UNK].

### 3.4 Pincode `GET /v1/pincodes/{pincode}`
- 200 `{"pincode":str, "valid":bool, "serviceable":bool}`
- `valid` is a syntax check: 5 and 7 digits → `valid:false`. `000000` and `999999` → `valid:true, serviceable:false`. Seed and gold PINs → `serviceable:true`.
- Non-digit input (`12345a`) → `404 NOT_FOUND "No such route"`.
- **Malformed and unserviceable are distinguishable** (Q-T5 resolved).

### 3.5 Writes. Every write returns the updated shipment snapshot `{awb, status, next_attempt, address, payment_mode, payment_link, opted_out}`.
| Route | Test | Result |
|---|---|---|
| reattempt | Sunday 12-27, +5 12-28, past 12-22 | `422 BAD_DATE "date must be between 2026-12-23 and 2026-12-26"`. The window is today..today+3 in IST. **Sunday was not separately observable**: this week's Sunday is +4. Retest on a Thu–Sat [UNK]. |
| reattempt | slot `night` | `422 BAD_SLOT` |
| reattempt | valid 12-24 afternoon | `200`, status `REATTEMPT_SCHEDULED`, `next_attempt` matches, timeline `REATTEMPT_SCHEDULED`. **The NDR becomes `closed`.** |
| reattempt | same-day (12-23 evening) | `200` (today is allowed) |
| reattempt | +3 (12-26), **no Idempotency-Key** | `200`. The key is optional. |
| address | PIN `000000` | `422 NOT_SERVICEABLE` (server-side serviceability check) |
| address | 5-digit PIN | `422 BAD_PINCODE "pincode must be 6 digits"` |
| address | **no landmark** | **`200`, written with `landmark:null`.** The TMS does not require landmark. |
| address | full valid | `200`. Address fields updated, status stays `NDR`, NDR stays open. Timeline `ADDRESS_UPDATED`. |
| payment-mode | `{"mode":"cod"}` | `422 BAD_MODE "Only prepaid is supported"` |
| payment-mode | `prepaid` | `200`, `payment_mode:"PREPAID_PENDING"`, **`payment_link:"https://pay.dellivery.example/<AWB>"`**, timeline `PAYMENT_LINK_SENT`. NDR stays open. |
| rto | with reason | `200`, status `RTO_CONFIRMED`, NDR closed |
| opt-out | `{}` | `200`, `opted_out:true`, timeline `CUSTOMER_OPTED_OUT`. NDR stays open. |
| reattempt after opt-out | | **`409 OPTED_OUT`** |
| reattempt after RTO | | **`200`. The status flipped from `RTO_CONFIRMED` back to `REATTEMPT_SCHEDULED`.** The TMS does not guard this transition. |

### 3.6 Idempotency [LIVE]
| Test | Result |
|---|---|
| Same key, same body | `200` + `Idempotent-Replay: true`, original response, no new timeline event |
| **Same key, different body** (different date and slot) | **`200` + `Idempotent-Replay: true`, returning the *original* result. The new payload is silently ignored.** There is no 409 or 422. |
| New key, new reattempt on an already scheduled shipment | **`200`. `next_attempt` is overwritten and a second `REATTEMPT_SCHEDULED` event is added.** |
| No key | Accepted and not deduplicated (consistent with the kickoff) |
| Retention period | [UNK]. Replay within ~5 minutes was confirmed. |

**Consequences [PROP]:**
1. **Each idempotency key is bound to a canonical payload hash in our ledger.** A changed payload means a new logical action and a new key, and only with explicit customer re-confirmation. Since the TMS will not tell us about a mismatch, we must detect it ourselves.
2. **Double-booking prevention is entirely ours.** Before any reattempt, read the shipment. If `next_attempt` is set or the status is not `NDR`, do not write a new booking without an explicit, customer-confirmed change.
3. **State guards are ours.** Never write reattempt, address or prepaid after `RTO_CONFIRMED`, and never write anything after opt-out. The TMS allows some of these.
4. Always send a key, even though it is optional.

### 3.7 Sandbox NDR `POST /v1/sandbox/ndr`
- `201` returns the full NDR, with AWB `DLVS…` and NDR ID `NDRS…` (different prefixes from the seed).
- `reason_code` and `language` are applied, including `hinglish`. `customer_name` is applied.
- **Every other field is copied from seed record #1**: same brand, city, PIN, line1, items, **phone**. `courier_remark` is always "Phone switched off…" even for ADDRESS_ISSUE, COD or REFUSED. `attempt_no` is 2.
- Created NDRs appear in the open list.
- **Consequence:** sandbox-created NDRs share one phone number. Contact-level opt-out would cross-suppress them (see readiness §7). Our logic must not depend on remark/reason consistency.

### 3.8 Webhooks `POST /v1/webhooks`
- **`{}` → `200 {}`** and **`{"url":"not-a-url"}` → `200 {"url":"not-a-url"}`.** There is no validation.
- These two calls **registered a non-functional placeholder** on our isolated tenant. It points to no real host, and no arbitrary public URL was registered.
- Delivery payload, signature, retries and replacement semantics remain **unverified**. They need a deployed endpoint we control (Stage 2/8).
- The docs state the event name `ndr.created`.

## 4. Questions resolved and still open
| ID | Status |
|---|---|
| Q-T1 list/lookup schema | **Resolved** (§3.1–3.2) |
| Q-T2 shipment schema and verification fields | **Resolved**: verify via `next_attempt`, `address.*`, `payment_mode` = PREPAID_PENDING, `status` = RTO_CONFIRMED, `opted_out` |
| Q-T3 idempotency | **Partly**: same key + different body silently replays the original. Retention unknown. |
| Q-T4 Retry-After / error schema | **Resolved**: integer seconds; error envelope as above; 5xx counts toward the budget |
| Q-T5 pincode | **Resolved** |
| Q-T6 payment link | **Resolved**: `payment_link` is returned and the TMS records `PAYMENT_LINK_SENT` |
| Q-T7 webhook | **Open**: no validation; payload and auth unknown |
| Q-T8 delivered transition | **Open**: none observed yet |
| Q-T9 writes on closed/RTO | **Resolved**: the TMS allows reattempt after RTO and blocks writes after opt-out (409). We must guard. |
| Q-T10 limiter type | **Partly**: 30/window, `Retry-After` counts down, consistent with a fixed 60 s window |
| Q-T11 sandbox NDR | **Resolved**: returns the AWB; created NDRs copy seed #1 |
| Q-T12 server-side date checks | **Resolved** for the window. Sunday unobservable this week. |
| New | Does `?awb=` status transition back to open after a later event? Retention of idempotency keys? Is the ordering of new NDRs in the open list stable (for incremental polling)? |

## Stage 2 addendum (2026-12-24, tenant `t0f85c1bb`)

- **Sunday is enforced server-side [LIVE].** A reattempt for Sun 2026-12-27 (inside today..+3) on a synthetic AWB returned `422` with code `SUNDAY`. This resolves the earlier [UNK]. Our policy still blocks Sunday locally first.
- Full open scan: 40 pages / 2,000 NDRs with 6 random 500s across 46 requests (about 13%), all recovered by bounded retries. No 429 occurred at 20/min. Details: `docs/stage-2-verification.md`.
