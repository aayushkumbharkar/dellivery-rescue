# Assumptions and open questions (Stage 0)

Each item has an ID, an owner who can resolve it, and a default that applies until it is resolved. Defaults are **assumptions**: the code must keep them configurable and must not present them as facts.

Owners: **ORG** = challenge organizers, **OPS** = Dellivery Ops/brand (stand-in: project owner), **SBX** = verify against the live TMS sandbox, **ENG** = engineering decision.

## 1. Unknown TMS API behavior (verify in the sandbox in Stage 2, with sanitized captures)

| ID | Question | Owner | Default until resolved |
|---|---|---|---|
| Q-T1 | Response JSON for `GET /v1/ndr` (list and `?awb=`): field names, the type of `next_page` (number or URL?), sort order, and whether `?awb=` returns a list or an object. | SBX | Parse tolerantly at the boundary; fail closed on missing `awb`/`ndr_id`/`reason_code`. |
| Q-T2 | `GET /v1/shipments/{awb}`: status values, timeline event schema, and which fields prove each write (date and slot, address fields, payment mode, RTO, opt-out). | SBX | No action is marked `verified` until a field-level match rule is written for it from real captures. |
| Q-T3 | Idempotency: retention period; behavior for the same key with a different payload (409? the first result?); whether a replay returns the original response. | SBX | Never reuse a key with a different payload. Enforce our own unique constraint on (case, action_type, action_version). |
| Q-T4 | `Retry-After` format (seconds or HTTP date). Error body schema. Is a 429 counted against the budget? | SBX | Handle both formats. Treat a 429 as consuming budget. |
| Q-T5 | Pincode response: how it tells malformed, unserviceable and unknown apart. | SBX | Only an explicit "serviceable" result allows a write; anything else blocks it. |
| Q-T6 | Does `payment-mode` return or trigger a payment link? How is payment completion represented? | SBX | Never mention a link the response does not contain (see C1). |
| Q-T7 | Webhook payload, event ID, signature/auth, retry semantics, and whether registration is per key. | SBX | Webhook only *triggers* a poll/lookup; it never creates a case from an unauthenticated body alone. |
| Q-T8 | Does the sandbox advance shipments to `delivered` or `rto` after a reattempt? How long does it take? | SBX | If it doesn't, "rescued" cannot be measured live. Report it as unmeasurable rather than estimating it. |
| Q-T9 | Is a write rejected when the NDR is closed or the shipment is already in RTO? What error appears? | SBX | Read the NDR/shipment status before any write; never write to closed cases. |
| Q-T10 | Is the rate limit a fixed window, a sliding window or a token bucket? | SBX | Token bucket at 24/min with burst ≤ 5. |
| Q-T11 | Does `POST /v1/sandbox/ndr` return the new AWB? Does it count against the rate limit? | SBX | Assume it does count. |
| Q-T12 | Do reattempt/address writes enforce our IST window and Sunday rule on the server side, or rely on us? | SBX | Rely on our own validation either way. |

## 2. Unspecified business rules

| ID | Question | Owner | Default |
|---|---|---|---|
| Q-B1 | Reminder delay after no reply. | OPS | Per-brand config. Default 2h, capped so it lands before the next delivery cut-off. The reminder is still sent only once. |
| Q-B2 | Reattempt eligibility by `attempt_no`. Is attempt 2 the final one before automatic RTO? | OPS | Both attempts are eligible. Policy is per brand. |
| Q-B3 | Holidays and courier non-working days beyond Sunday. | OPS | Only Sunday is excluded. **No holiday calendar is invented.** |
| Q-B4 | Opt-out scope: this AWB, this phone within the brand, or this phone within the tenant? | OPS/ORG | Phone within the tenant, locally (see C5). |
| Q-B5 | Which phrases count as STOP? Is only the literal `STOP` meant, or Hindi/Tamil equivalents too? | ORG/OPS | A whole-message case-insensitive match on `STOP` (plus `STOP` with punctuation) opts out deterministically. Clear multilingual opt-out phrases ("message mat karo", "बंद करो", "நிறுத்து") are flagged by the classifier; we then ask one confirmation question unless the brand config says to opt out immediately. |
| Q-B6 | Can the agent start RTO on its own when the customer refuses at the door ("refused at door", 136 events), or only after the customer confirms? | OPS | RTO only after explicit confirmation in chat. |
| Q-B7 | Unreachable cut-off: when does a case with no response at all go to Ops? Is that the same as the reminder rule? | OPS | Reminder, then Ops immediately after the reminder delay. |
| Q-B8 | Can the customer change the city, or only line1/landmark/PIN? | OPS | City changes are allowed only if the TMS pincode check passes for the new PIN. |
| Q-B9 | How many invalid PIN or date attempts are allowed before escalating? | OPS | 2 invalid attempts per field → Ops. |
| Q-B10 | Does a human operator's write go through the same policy engine? | ENG | Yes. Operators can override only with a reason; the override is logged in the timeline. |
| Q-B11 | Same-day reattempt: is there a cut-off hour after which today is not offered? | OPS | Today is offered until a configurable cut-off (default 14:00 IST). After that, offers start tomorrow. Validation still *accepts* any date inside the documented window. |

## 3. Evaluator behavior (organizers)

| ID | Question | Default |
|---|---|---|
| Q-E1 | Evaluator HTTP timeout per call. A turn may wait up to ~60s for rate-limit budget. | Aim for p95 < 20s. If the budget is exhausted, return an honest "we are processing / Ops will follow up" rather than exceed an assumed 60s. |
| Q-E2 | How are `no_reply` (21) cases exercised? The messages endpoint can't express silence. | Provide an internal, flag-gated clock-advance hook for our harness. Assume the organizer may wait, or check TMS/console state. |
| Q-E3 | After STOP, what should `/messages` return for further texts? | `{"messages":[]}`. No outbound text at all. |
| Q-E4 | Do the organizers use one key for all conversations or one per conversation? Do they run conversations concurrently? | Support both. The limiter is keyed by key fingerprint. |
| Q-E5 | Is the first message (the one returned by `create`) expected to be the reason-specific opener? Is more than one message per turn allowed? | One opener, in the preferred language or English fallback. Multiple messages are allowed but kept to ≤ 2. |
| Q-E6 | Is the exact list of M5 "required metrics" published? | Use the [DISC] operational metric list (see `evaluation-plan.md` §2). |
| Q-E7 | Are the 300 conversations replayed verbatim against fresh sandbox NDRs (via `sandbox/ndr`), or against seeded AWBs of the same reason? | Our harness creates sandbox NDRs by reason and language, then replays the customer turns. |
| Q-E8 | Is the deployment expected to be publicly reachable for the evaluator? | Yes, on a public HTTPS URL. |

## 4. Product and operational assumptions

| ID | Assumption |
|---|---|
| A-P1 | Proactive outreach is out of scope. The customer reaches the chat through a signed shipment-scoped link (demo) or through the eval API. "Contacted" means a message was attempted; "delivered" means a confirmed channel delivery (the customer opened the link or replied). |
| A-P2 | The console is used by a small number of operators. Authentication is simple: one operator role and one lead role. |
| A-P3 | Language: `preferred_language` is used when present. Otherwise, or if the customer writes in a different language or script, we detect from the customer's text and switch. Hinglish stays in Roman script; Hindi uses Devanagari; Tamil uses Tamil script. |
| A-P4 | Brands: 10 brands, each configured with tone, enabled actions, languages, reminder delay and serviceability behavior. A default config applies to unknown brands. |
| A-D1 | Message bodies are stored in the primary DB for the console conversation view (access-controlled). They are never written to logs, traces or the third-party LLM unmasked. |
| A-D2 | Raw pilot data stays in `data/raw/` (gitignored). Committed fixtures are synthetic or anonymized and are reviewed before committing. |
| A-D3 | Address `city` defaults to the NDR city (see C4). |
| A-C1 | Cost per rescued shipment = (LLM tokens × configured price + telephony + other variable cost) ÷ rescued shipments. Prices come from config and are never hardcoded as facts. |
| A-H1 | Hosting is free tier (see `architecture.md` §8). If the free CPU limit is hit, the fallback is the lowest paid tier; this needs the owner's approval. |

## 5. Privacy decision needed before Stage 4

| ID | Question | Owner |
|---|---|---|
| Q-P1 | Can a customer-typed address fragment (line1/landmark, with digits and phone numbers masked) be sent to the LLM provider under the API's standard no-training terms, given that M6 says to mask addresses? Or must address extraction be fully deterministic/structured? | ORG/owner |
| Q-P2 | Can customer names be sent to the LLM? (Needed only for greetings; the default is no, and the template inserts the name after generation.) | owner |

## 6. Missing inputs (blocking items marked)

| ID | Item | Blocks |
|---|---|---|
| M-1 | `dellivery_pack_v1.1.zip` (brief, kickoff transcript, both JSONL files) | **Stage 1 evaluation harness and fixtures.** Also blocks independent validation of every dataset number. |
| M-2 | Original TMS docs page or OpenAPI file, plus a sandbox base URL and key | **Stage 2 adapter completion.** Stage 1 design can proceed. |
| M-3 | The organizers' original requirement text (M1–M6, G1–G2, bonus) | Not blocking. Useful to confirm the exact M5 metrics. |
| M-4 | LLM provider and API key; hosting account | Stage 2/4 |
