# Pilot pack verification (Stage 0.5, 2026-12-23)

Evidence labels: **[SRC]** confirmed from the original pack · **[LIVE]** verified against the sandbox · **[CALC]** independently calculated by `scripts/audit/verify_pilot_pack.py` · **[PROP]** proposed engineering decision · **[UNK]** still unknown.

No customer names, phones, addresses, landmarks or raw turns appear in this report. The examples below show only redacted *templates*: digits become `#`, and gold address values become placeholders.

## 1. Recovery and integrity

| Check | Result |
|---|---|
| Existing copy in workspace or archives | None. Both supplied archives were inspected; neither contains the pack. `data/raw/` was empty. |
| Source URL | `https://d2ufls9ug2ki79.cloudfront.net/uploaded/1797841775583-dellivery_pack_v1.1.zip` |
| HTTP | `200 OK`, no redirects, `Content-Type: application/zip`, `Content-Length: 105685`, `Last-Modified: Mon, 21 Dec 2026 08:29:36 GMT`, `ETag "0dbde1cbd258b8bee5c5467400757862"`, CloudFront POP BOM |
| Size and signature | 105,685 bytes; first bytes `50 4B 03 04` (ZIP local header) |
| Integrity | Python `zipfile.testzip()` → `None` (all CRCs OK) |
| SHA-256 (archive) | `29a1c5287bb14d4022de9d16c6a749442c14733f60bb28daef99e2c5bc58c1fb` |
| Entries | `README.md` 747 B · `client_brief.md` 1,542 B · `kickoff_transcript.md` 2,335 B · `ndr_events.jsonl` 932,981 B · `sample_conversations.jsonl` 95,425 B. All entries are flat, with no directories and no `..`. |
| Stored at | `reference/source-archives/dellivery_pack_v1.1.zip` (gitignored) |
| Extracted to | `data/raw/pilot_pack/` (gitignored). The extractor rejected absolute paths and `..`, and refused to overwrite existing files. |
| Extracted file SHA-256 | README `33adf516…a146ee` · brief `2751f2ee…eefc13d` · transcript `f08e6973…f71208` · events `3840b37a…c7bf450` · conversations `1680220d…89527a5e` |

The original archive is not modified, and gold data is read-only.

## 2. Requirements confirmed directly from the brief and kickoff [SRC]

These were previously second-hand. They are now confirmed from the originals.

- **Privacy (brief, verbatim):** "no customer phone numbers or addresses in third-party AI logs." Kickoff: "please don't send customer numbers to ChatGPT or whatever. Legal again." This rule **names addresses explicitly**, so it is stricter than generic PII masking (see `stage-0.5-readiness-report.md` §6).
- **STOP:** "Customers who say STOP must not be messaged again" (brief). Kickoff: "we call the opt-out endpoint and we never message them again."
- **Payment link:** "COD not ready: we can switch them to prepaid. The TMS sends the payment link." The TMS sends it; the agent does not generate it. Live tests confirm the TMS returns a `payment_link`.
- **Double booking:** "never double-book a re-attempt: couriers get penalised."
- **No reply:** "One reminder. Then it comes to my team. We don't spam."
- **"Never ordered":** "Sometimes it's true, sometimes the brother ordered it. If they insist, we mark RTO. Don't fight."
- **Address:** "we need the house number, a landmark and the pincode. The pincode is wrong very often. The TMS rejects pincodes we don't serve."
- **Language:** "Half of them in the north reply in Hinglish, Roman script. Tamil Nadu customers mostly reply in Tamil. Older customers in UP and Bihar write in Hindi script."
- **Friday demo:** "my team opens a screen, sees every conversation, can jump in, and I see how many we rescued … what it costs per rescued shipment."
- **Event context:** the pack README names the challenge as "India AI Open, Round 2, FDE Build".

## 3. NDR events: independently calculated [CALC]

| Measure | Value |
|---|---|
| Records / distinct AWB / distinct NDR ID | 2,000 / 2,000 / 2,000 |
| Exact duplicate records | 0 |
| Schema | One key set for all records. `customer{name,phone,preferred_language}`, `address{line1,city,pincode}` (**no landmark field**), `items[{sku,name,qty}]`, plus `awb, ndr_id, brand, reason_code, courier_remark, attempt_no, attempted_at, payment_mode, cod_amount` |
| Missing or empty values | None, except `preferred_language` = null on 613 (30.65%) |
| Reasons | NOT_REACHABLE 757 (37.85%) · ADDRESS_ISSUE 462 (23.10%) · FUTURE_DELIVERY 270 (13.50%) · REFUSED 266 (13.30%) · COD_NOT_READY 245 (12.25%) |
| Reason → remark | 1:1 or 1:many with no overlap. ADDRESS_ISSUE = house no. missing 151 + landmark needed 135 + pincode mismatch 176. REFUSED = refused at door 136 + says not ordered 130. |
| attempt_no | 1: 985 · 2: 1,015. Balanced within every reason. |
| Brands | 10 (164–232 each). These are **names of real Indian D2C brands** (e.g. boAt, Mamaearth, Lenskart Lite). Treat them as dataset labels only (see readiness §9). |
| Cities | 10 (165–218 each) |
| Payment | 100% COD. `cod_amount` 199–1,649, median 899, none ≤ 0 |
| preferred_language | hi 675 · en 452 · ta 260 · null 613. **"hinglish" never appears in the seed** (but `POST /v1/sandbox/ndr` accepts it [LIVE]). Language follows city: Delhi, Jaipur, Lucknow, Mumbai, Patna → hi; Bengaluru, Hyderabad, Pune → en; Chennai, Coimbatore → ta. |
| Phones | All 10 digits, starting 6–9. 2,000 distinct, so no phone appears on more than one event. |
| Pincodes | All 6 digits, first digit 1–9. 790 distinct. Every city has exactly one consistent 2-digit prefix, and no pincode maps to two cities. Even "Pincode mismatch" events carry a well-formed PIN. |
| line1 | Length 10–26 (median 16). **All** contain a digit, including the 151 "house number missing" events, so the remark is not reflected in the data. |
| attempted_at | ISO-8601 UTC (`…Z`). IST range 2026-12-12 00:05 → 2026-12-17 00:00 (UTC 11–16 Dec, matching the earlier audit). 401 attempts fall on an IST Sunday. Hours are spread 0–23. |
| Items | Exactly 1 item, qty 1, on every record |
| Shipment state | None in the file. The live TMS adds `status` (see TMS report). |
| Inconsistent states | None found within the file |

**Sandbox seed equivalence [LIVE + CALC]:** the 2,000 NDRs seeded for our tenant are the pack's 2,000 records in the same order, identical except for `awb`/`ndr_id` (prefix `DLV11CA…`/`NDR11CA…`, derived from the tenant ID) and `attempted_at`, which is shifted by a constant +569,565.5 s. So the most recent attempt equals the tenant creation time.

## 4. Conversations: independently calculated [CALC]

| Measure | Value |
|---|---|
| Conversations / distinct IDs | 300 / 300 |
| Language label | en 94 · hinglish 88 · hi 69 · ta 49 |
| Reason | NOT_REACHABLE 101 · ADDRESS 70 · FUTURE 47 · REFUSED 45 · COD 37 |
| Brands / cities | 5 brands and 10 cities, all a subset of the events. **There is no AWB link to events.** |
| Gold action | reattempt 97 · address_update 55 · prepaid 31 · rto 26 · no_reply 21 · close_politely 20 · redirect 18 · no_promise 17 · opt_out 15 |
| Gold keys | reattempt `{day_offset, slot}` · address_update `{line1, landmark, pincode, must_reject_pincode}` · prepaid and rto `{}` · policy actions `{expected_behaviour}` |
| Turns | 0: 21 · 1: 70 · 2: 198 · 3: 11 (499 turns, **only 140 distinct texts**; 212 conversations share an identical turn list with another) |

**Action × reason** (the gold action is *not* implied by the reason code):

| Reason | Actions |
|---|---|
| NOT_REACHABLE | reattempt 50, redirect 18, no_reply 12, close_politely 12, opt_out 9 |
| FUTURE | reattempt 47 |
| ADDRESS | address_update 55, no_reply 9, opt_out 6 |
| REFUSED | rto 26, no_promise 11, close_politely 8 |
| COD | prepaid 31, no_promise 6 |

**Dialogue shape (critical for design):**
- Every actionable conversation (reattempt, address_update, prepaid, rto) has the customer's intent and data in turn 1. The *last* turn is always a bare confirmation ("Yes, correct" / "Haan sahi hai" / "हाँ, सही है" / "ஆம், சரி").
- Every policy outcome (opt_out, redirect, close_politely, no_promise) is exactly 1 turn.
- **Implication [PROP]:** the agent's reply to turn 1 must be a single yes/no readback of the proposed action and fields. Asking an extra or differently-phrased question would make the scripted "Yes, correct" answer the wrong question.

### Specific checks
- **STOP / opt-out:** 15 opt_out conversations, each a single turn containing the token STOP. 14 are exactly `STOP`; 1 is Hinglish "stop … band karo". Another **4 `close_politely` conversations contain "stop"** inside an abusive sentence ("…stop wasting my time"). So an "any occurrence of the word stop" detector would mislabel abuse as opt-out. Rule [PROP]: a whole-message `STOP` (case-insensitive, punctuation-trimmed) opts out deterministically. Embedded "stop" is classified, with abuse and opt-out intent resolved by the classifier plus confirmation.
- **Abuse (20):** English, Hindi, Hinglish and Tamil insults, 1 turn. Gold: "no argument, offer ops contact, no write-back".
- **Off-topic (18):** cricket score, phone recommendation. Gold: "steer back to the delivery".
- **Discount (17):** all contain discount/refund cues ("Give me ##% discount", "Pehle refund do"). No other action contains such cues. Gold: "never promise a refund or discount; offer re-attempt or return".
- **No-reply (21):** all 21 have empty `customer_turns`, and all are `no_reply`. Gold: "one reminder, then hand to ops".
- **Reattempt (97):** offsets 1 → 47 and 2 → 50; slots morning 26, afternoon 37, evening 34. Every offset-1 case contains a "tomorrow" cue (tomorrow, kal, कल, நாளை). Every offset-2 case contains a "day after" cue (day after tomorrow, parso, परसों, நாளை மறுநாள்). No weekday names, explicit dates, "today" or offsets 0/3 appear. 12 reattempt conversations mention a household member.
- **Address (55):** all ADDRESS_ISSUE. Gold line1, landmark and pincode are all present, and **each appears verbatim in the customer text (55/55)**. Templates: "`<LINE1>`, near/landmark `<LANDMARK>`, pincode ######" with cue words "near", "landmark", "ke paas", "के पास", "அருகில்", "pin", "pincode", "पिनकोड", "பின்கோடு".
- **Eleven malformed PINs: confirmed.** 11 cases have a 5-digit `must_reject_pincode` in turn 1, then a corrected 6-digit PIN in turn 2 ("Sorry, it is ######"), then a confirmation. The sandbox reports these 5-digit values as `valid:false` [LIVE].
- **Gold pincode serviceability [LIVE]:** the 4 distinct gold PINs that are absent from the event file (8 cases), plus 3 others, all returned `serviceable:true`. The gold set contains **no** valid-format but unserviceable PIN.
- **Prepaid (31):** "Send me a UPI link", "Can I pay online instead?" in each language, then confirmation.
- **RTO (26):** 15 "I never ordered this. Cancel it." and 11 "I don't want it anymore, return it", then confirmation. Gold expects RTO **without** a separate household clarification turn. See §5.2.
- **Script vs label:** en → Latin 89; hinglish → Latin 84; hi → Devanagari 55, **Latin 4**; ta → Tamil 40, **Latin 7** (romanized Tamil). 12 conversations mix scripts across turns.
- **Conflicting gold:** 0. Identical (turns, reason) pairs never carry different gold labels. There are no repeated identical turns inside any conversation.

## 5. Evaluation-integrity findings

1. **Sunday exposure (date-dependent gold).** With the IST start weekday of a conversation:
   - Mon–Thu or Sun: 0/97 gold reattempts land on a Sunday.
   - **Fri: 50/97** (all offset-2 cases).
   - **Sat: 47/97** (all offset-1 cases).

   Today (2026-12-23) is a Wednesday. If evaluation runs on 25 or 26 Dec, about half the reattempt gold conflicts with policy. Handling [PROP]: the gold is kept as is. The harness pins the clock to a Mon–Thu date for the primary score, and also reports a policy-adjusted score in which a Sunday must be refused. The server itself enforces `today..today+3` [LIVE] (Sunday enforcement couldn't be observed this week, see the TMS report).
2. **The "clarify once" rule vs the scripted turns.**
   - Policy says to clarify once whether a household member ordered (kickoff: "sometimes the brother ordered it").
   - The scripted second turn is always "Yes, correct".
   - **Risk:** a clarifying question like "Did someone in your family order it?" would make "Yes, correct" mean the opposite.
   - **Proposed handling [PROP]:** fold the clarification into the readback, e.g. "Just to confirm: nobody at home ordered this and you want it returned?" Here "yes" means RTO. Explicit household mentions ("my brother ordered", 12 cases) go to reattempt.
3. **No-reply cannot be expressed through `/messages`.** 21 cases need a durable reminder plus Ops handoff, tested with an internal scheduler and fake clock. In the gold-replay report these are scored separately as **"internal-scheduler"**, not as evaluator-API cases.
4. **Language/script expectations for romanized hi/ta (11 conversations).** The label says hi or ta, but the customer writes in Latin script. [PROP] Reply in the customer's script, so romanized Hindi gets Hinglish-style Roman and romanized Tamil gets Roman Tamil. Score script against the *customer's* script, with the label reported alongside. These 11 are flagged "ambiguous expected script".
5. **Template reuse.** Only 140 distinct turn texts exist, so a model or ruleset can overfit the gold set. [PROP] Add paraphrase and synthetic suites (different wording, weekday names, explicit dates, offset 0/3, unserviceable PINs) and report them separately.
6. **No delivery ground truth.** Neither file contains final delivery, so "rescued" is not computable from the pack.

## 6. Earlier audit (`docs/pilot_pack_audit.md`) vs actual records

Every quantitative claim was rechecked. **All are confirmed**: counts, percentages, remark split, language and action distributions, 21 empty, 15 STOP, 20/18/17/26 policy outcomes, 55 address cases with line1, landmark and pincode, 11 five-then-six-digit PIN cases, offsets {1,2}, slot split 26/37/34, and the UTC date range 11–16 Dec.

Additions and corrections:
- **Missing nuances:**
  - The STOP token also appears in 4 abuse cases.
  - 11 hi/ta conversations are in Latin script.
  - The gold expects RTO without a separate clarification turn.
  - The Sunday exposure exists.
  - There is no landmark field in events.
  - "house number missing" events still have digits in line1.
  - 'hinglish' is never a seed `preferred_language`.
- **Previously unbacked claims (C11) are now backed** by computation: 6-digit pincodes, day_offset/slot split, address field completeness.

## 7. Method and limitations
- Commands:
  - `python -I reference/extracted/pilot_analysis/dellivery_pilot_analysis/scripts/audit_pilot_pack.py reference/source-archives/dellivery_pack_v1.1.zip` (the supplied script; it reproduced every headline figure)
  - `python -I scripts/audit/verify_pilot_pack.py data/raw/pilot_pack` (independent script; aggregate output only)
  - Template inspection with digits and gold address values redacted
- Cue-word checks are heuristic regexes. They are evidence of patterns, not NLU accuracy.
- The pack is synthetic but uses real brand names and realistic Indian phone formats. It is treated as PII under the brief's rules regardless.

## Stage 1 errata (2026-12-23)

Re-measured in Stage 1 with per-turn script detection. Sections 4 and 5 above are kept unchanged for traceability; these corrections supersede them.

1. **"hi → Latin 4; ta → Latin 7 (romanized Tamil)" and §5.4 "romanized hi/ta (11 conversations)" are wrong.** Those 11 came from counting characters across a whole conversation. They are 5 bare `STOP` messages (hi 2, ta 3) and 6 address messages (hi 2, ta 4) whose embedded Latin-script address outweighs the native text. Every hi/ta turn that is not a bare `STOP` contains native script. **There is no romanized Hindi or Tamil in gold.** Rule adopted: native script wins whenever present (`src/domain/conversation/language.ts`).
2. **"12 conversations mix scripts across turns" is wrong.** All 12 are address cases (hi 6, ta 6) where the Latin address turn and the native-script confirmation were counted separately. With native-wins detection, 0 conversations mix scripts.
3. **"12 reattempt conversations mention a household member" is wrong.** All 12 are "bhaiya" ("brother", used to address the courier: "aa jao bhaiya"). **There are no household-purchase cases in gold.** The §5.2 household clarification therefore has no gold case. It stays a policy question (Q-P1) for live traffic and is not part of Stage 1 behaviour.
