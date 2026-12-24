# Dellivery Rescue — source of truth (Stage 0, frozen 2026-12-23)

This document records what is **confirmed**, where each fact comes from, and how conflicts between sources are resolved. Anything not listed here as confirmed is an assumption (see `assumptions-and-open-questions.md`).

## 1. Source inventory and precedence

| Tier | Source | Ref | Available? |
|---|---|---|---|
| 1 | Challenge requirements (M1–M6, G1–G2, bonuses, evaluator contract) as given in the Stage 0 brief, 2026-12-23 | `[ORG]` | Yes, second-hand via the project owner's prompt. No original organizer document is in the repo. |
| 2 | Original pilot pack `dellivery_pack_v1.1.zip`: README, `client_brief.md`, `kickoff_transcript.md`, `ndr_events.jsonl` (2,000), `sample_conversations.jsonl` (300) | `[PACK]` | **No.** Not in the repo, not in either archive, `data/raw/` is empty. |
| 3 | The original TMS API documentation page or OpenAPI file | `[TMS-ORIG]` | **No.** Only the derived summary `docs/tms-integration.md` exists. |
| 3* | `docs/tms-integration.md` (says it is "based on the TMS API documentation supplied") | `[TMS]` | Yes. Treated as tier 3 for routes and request bodies because it is the only route-level source. Its other guidance counts as tier 4. |
| 4 | `docs/discovery.md` | `[DISC]` | Yes |
| 4 | `docs/implementation_contract.md` | `[IC]` | Yes |
| 4 | `docs/pilot_pack_audit.md` | `[PPA]` | Yes |
| 4 | Archive-only notes in `reference/extracted/pilot_analysis/dellivery_pilot_analysis/`: `docs/tms_contract_pending.md`, `docs/voice_research.md`, `evaluation/pilot_pack_schema.md`, `scripts/audit_pilot_pack.py`, `README.md` | `[TCP]` `[VOICE]` `[SCHEMA]` `[SCRIPT]` `[PA-README]` | Yes |
| 5 | Engineering assumptions | `[ASSUMP]` | `assumptions-and-open-questions.md` |

**Integrity checks performed**
- The four files in `docs/` are byte-identical (after normalizing line endings) to their copies inside the archives.
- Archive SHA-256: `dellivery_pilot_analysis.zip` = `9d8831ab…c29d3c`, `dellivery_tms_integration_spec.zip` = `1d226834…94b2d`.

**Consequence:** every fact about the client brief, the kickoff and the datasets is **second-hand**, taken from tier-4 documents. Section 4 marks these facts *"tier 2 via [X]"*. They are accepted for planning, but they are not yet independently verified.

## 2. Confirmed facts

### 2.1 Business context
| # | Fact | Source |
|---|---|---|
| B1 | Dellivery ships for ~2,000 D2C brands. ~18% of COD shipments fail first attempt. | tier 2 via [DISC] |
| B2 | A 40-person NDR desk in Gurugram works from a spreadsheet and reaches ~35% of customers, often after RTO marking. | tier 2 via [DISC] |
| B3 | An RTO costs the brand ₹150–₹200 in two-way freight. | tier 2 via [DISC] |
| B4 | Targets: reach every NDR customer within 30 minutes; reduce pilot-brand RTO from 31% to <24% over four weeks; reattempt success >70%; median resolution <2h. | tier 2 via [DISC] |
| B5 | The Ops head's "₹10 per rescued shipment" comment is a finance watchpoint, not a hard limit. | tier 2 via [DISC] |
| B6 | A WhatsApp-style web chat is acceptable for the pilot. An approved WhatsApp Business account is not required. | tier 2 via [DISC] |

### 2.2 Operating rules
| # | Rule | Source |
|---|---|---|
| R1 | Reattempt window: today through today+3 calendar days (inclusive), Sunday excluded, IST calendar. | tier 2 via [DISC]; [IC]; [TMS] §5 |
| R2 | Slots are exactly `morning`, `afternoon`, `evening`. | [DISC], [IC], [TMS] |
| R3 | Send one reminder to non-responders, then hand the case to Ops. Reminder timing is **unspecified**. | tier 2 via [DISC]; [IC] |
| R4 | Never promise refunds, discounts or free delivery. | [ORG] M6; tier 2 via [DISC] |
| R5 | "Did not order": clarify once (could a household member have ordered?). If the customer insists, mark RTO. | tier 2 via [DISC]; [IC] |
| R6 | Abuse: end politely, do not argue, no TMS write-back. | [DISC]; [IC]; [PPA] |
| R7 | STOP: call the TMS opt-out endpoint. After that, no further messages. | [ORG] M6; tier 2 via [DISC]; [IC] |
| R8 | Mask PII (phone, address) in prompts and logs. | [ORG] M6; tier 2 via [DISC] |
| R9 | Call the pincode serviceability endpoint before writing a corrected address. | tier 2 via [DISC]; [TMS] |
| R10 | Polling is required even with webhooks, because webhooks drop events. | tier 2 via [DISC]; [TCP] |
| R11 | A scheduled reattempt is not a rescue. Count a rescue only after the shipment is later delivered. | [DISC]; [IC] |

### 2.3 TMS contract (routes and bodies from [TMS]; response schemas **not documented**)
| # | Capability | Source |
|---|---|---|
| T1 | Auth: `Authorization: Bearer <key>`. Sandbox key from `POST /v1/sandbox/tenants` `{"name"}`. | [TMS] §1 |
| T2 | Rate limit 30 req/min **per key**. 429 carries `Retry-After`. Transient 5xx should be retried. Intermittent 500s occur. | [TMS] §2; tier 2 via [DISC] |
| T3 | `GET /v1/ndr?status=open|closed&page=&per_page=50`. Paginate until `next_page` is `null`. | [TMS] §2; tier 2 via [DISC] (50/page) |
| T4 | `GET /v1/ndr?awb=<awb>` (single AWB lookup) | [TMS] |
| T5 | `GET /v1/shipments/{awb}` returns status and timeline; this is the read-after-write source. | [TMS] |
| T6 | Writes: `POST /v1/shipments/{awb}/reattempt {date,slot,note}`, `/address {line1,landmark,city,pincode}`, `/payment-mode {mode:"prepaid"}`, `/rto {reason}`, `/opt-out {}` | [TMS] |
| T7 | All writes accept `Idempotency-Key`. The TMS deduplicates when the key is supplied and does not when it is absent. | [TMS]; tier 2 via [DISC]/[TCP] |
| T8 | `GET /v1/pincodes/{pincode}` (serviceability) | [TMS] |
| T9 | `POST /v1/webhooks {url}` (HTTPS) | [TMS] |
| T10 | `POST /v1/sandbox/ndr {reason_code,language,customer_name}` | [TMS] |
| T11 | Each tenant key receives its own copy of the 2,000 NDRs, with its own AWB/NDR-ID prefixes and fresh attempt times. | tier 2 via [PPA] |

### 2.4 Evaluator contract (preserve exactly)
| # | Fact | Source |
|---|---|---|
| E1 | `POST /api/eval/conversations` request `{"awb","tms_api_key"}` → response `{"conversation_id","messages":[{"text"}]}` | [ORG]; [IC] |
| E2 | `POST /api/eval/conversations/{id}/messages` request `{"text"}` → response `{"messages":[{"text"}]}`, returned only after agent processing **and** any TMS write-back and verification are complete. No `202`. | [ORG]; [IC]; [TMS] §7 |
| E3 | Routes are enabled behind `EVAL_API_ENABLED=true`. | [IC] |

### 2.5 Dataset facts (tier 2 via [PPA]; not independently recalculated, see §4)
- Events: 2,000 records, 2,000 distinct AWBs and NDR IDs, 10 brands, 10 cities, 100% COD, `preferred_language` null on 613 (30.65%), `attempt_no` 1 = 985 / 2 = 1,015. Static timestamps 11–16 Dec 2026.
- Reasons: NOT_REACHABLE 757, ADDRESS_ISSUE 462, FUTURE_DELIVERY 270, REFUSED 266, COD_NOT_READY 245.
- Courier remarks: 8 patterns. Their counts reconcile exactly to the reason totals: 176+151+135 = 462 address issues, and 136+130 = 266 refusals.
- Conversations: 300. Languages: English 94, Hinglish 88, Hindi 69, Tamil 49. Gold actions: reattempt 97, address_update 55, prepaid 31, rto 26, no_reply 21, close_politely 20, redirect 18, no_promise 17, opt_out 15. Reattempt gold uses `day_offset` ∈ {1,2} only, with slots morning 26 / afternoon 37 / evening 34. 11 address cases contain a malformed 5-digit PIN first (gold `must_reject_pincode`).
- Every count and percentage above is internally consistent (arithmetic check in the Stage 0 report).

## 3. Conflicts and their resolution

| # | Conflict | Sources | Resolution |
|---|---|---|---|
| C1 | **Payment link.** The kickoff says the TMS can generate a payment link, and [IC] says to "offer the TMS-generated payment link". The route list in [TMS] has **no** payment-link endpoint, only `payment-mode {mode:"prepaid"}`. | tier 2 via [DISC]/[TCP] vs [TMS] §5 | Use only `payment-mode`. Show a link to the customer **only if** the sandbox response to that call actually contains one. Otherwise say the payment mode was switched to prepaid and promise no link. Verify in the sandbox (Q-T6). |
| C2 | **Provenance of the TMS contract.** [TCP] says the TMS docs page could not be fetched (DNS failure). [TMS] says it is based on the supplied docs. The original docs are not in the repo. | [TCP] vs [TMS] | Use [TMS] for routes and bodies (tier 3*). Before the Stage 2 adapter is finalized, obtain the original docs or verify every route against the live sandbox. This blocks Stage 2 completion, not Stage 1. |
| C3 | **Action-ledger statuses.** [IC] lists `pending, in_flight, unknown, verified, failed, cancelled`. [TMS] §4 adds `needs_human_review`. | [IC] vs [TMS] | Use the union: add `needs_human_review` as a terminal status that escalates to Ops. |
| C4 | **Address fields.** TMS body needs `line1, landmark, city, pincode`. Gold labels contain `line1, landmark, pincode` (no city). [IC] asks for "house/flat number, address line, landmark and pincode". | [TMS] vs [PPA]/[SCHEMA] vs [IC] | Fold house/flat number into `line1`. Default `city` to the NDR record's city unless the customer gives a different one. If a city change makes the TMS pincode check fail, ask again. Score gold on `line1`, `landmark`, `pincode` only. (Assumption A-D3.) |
| C5 | **Opt-out scope.** [IC] says suppression is "for that contact/tenant as required by policy". [TMS] says the local record is "tenant-scoped". The TMS endpoint is per-AWB. | [IC] vs [TMS] | Locally, suppress the **contact (phone hash) within the tenant**, which is the conservative choice. Call TMS opt-out for the current AWB. Whether opt-out also covers other AWBs for the same phone is open question Q-B4. |
| C6 | **Typo in [IC] acceptance criteria:** "No-refund/no-discount/no-free-delivery claims **can** be emitted." | [IC] vs [ORG] M6, [DISC] | Read it as "**cannot**". [ORG] M6 and [DISC] are unambiguous. |
| C7 | **Abuse outcome detail.** [PPA] says to offer Ops contact. [IC] says polite closure with no write-back. | [PPA] vs [IC] | Both apply: send a polite closing message that says a human can help, make no TMS write, and mark the case `closed_abuse` in the Ops queue. No extra escalation is triggered by default. |
| C8 | **Eval key persistence.** [IC] says not to persist the evaluator's `tms_api_key` in plaintext. But `/messages` carries no key, while later turns must write to the TMS with it. | [IC] vs [ORG] E2 | Store the key **encrypted** (AES-GCM, server-side secret), bound to the conversation, with a TTL. Never log it or return it. Derive rate-limiter identity from an HMAC fingerprint of the key. |
| C9 | **PII masking vs address extraction.** M6/[DISC] forbid sending addresses to third-party LLMs. The address path needs the customer's free-text address (Hindi/Tamil/Hinglish) turned into fields, and the evaluator sends it as plain text. | [ORG] M6 vs [ORG] M3 | **Unresolved; needs a decision in Stage 1 (Q-P1).** Proposed default: deterministic extraction first (PIN, house number, landmark cue words); send the LLM only a masked copy (digits and phones tokenized); the web chat offers a structured address form. See `architecture.md` §6. |
| C10 | **Reattempt window vs gold labels.** Gold reattempts use `day_offset` 1/2 relative to "today". When the evaluation runs on a Friday or Saturday, offset 1 or 2 can fall on a Sunday, which policy forbids. | [PPA] vs R1 | Policy wins: a Sunday is never written. The eval harness flags these cases as *date-dependent* and scores them against policy-adjusted expectations, never by rewriting gold (see `evaluation-plan.md` §4). |
| C11 | **Unsupported claims in [PPA].** The prior audit states facts that its own script does not compute: every event has a 6-character pincode; the `day_offset` and slot split; address cases including line1/landmark. | [PPA] vs [SCRIPT] | Keep these as tier-4 claims until the raw pack is available and a script recomputes them (Stage 1 task). |
| C12 | **Hosting hint.** [TMS] §3 says "Worker instances / per-isolate", and the requested `.gitignore` includes `.dev.vars`; both imply Cloudflare Workers. No source *requires* it. | [TMS] | Treated as a recommendation, not a requirement (see `architecture.md` §8). |

## 4. What is *not* verified
- The original pilot pack (tier 2) has not been seen. All dataset statistics are second-hand.
- No TMS response schema, error schema, webhook payload, webhook authentication, idempotency retention or conflict behavior is documented.
- The challenge's exact M5 "required metrics" list and the evaluator's timeouts and scoring method are not given verbatim.
