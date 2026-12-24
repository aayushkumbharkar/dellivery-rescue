# Stage 0.5 readiness report (2026-12-23)

**Decision: READY FOR STAGE 1, with four owner decisions (§11) that must be taken during Stage 1 and before Stage 2 or Stage 4 starts.**

Labels: **[SRC]** original pack · **[LIVE]** sandbox-verified · **[DOC]** official-docs research · **[PROP]** proposed decision · **[UNK]** unknown.

## 1. Recovered
| Item | Status | Evidence |
|---|---|---|
| Original pilot pack v1.1 | **Recovered and verified** | HTTP 200, 105,685 B, `PK\x03\x04`, testzip OK, SHA-256 `29a1c528…58c1fb`. Stored in `reference/source-archives/`, extracted to `data/raw/pilot_pack/` with traversal checks. Both are gitignored. |
| Client brief and kickoff transcript | **Read in full** | See `pilot-pack-verification.md` §2 |
| TMS docs | **Retrieved** (plain-text root page). No OpenAPI exists. | `tms-sandbox-verification.md` §1 |
| Sandbox tenant | **Created** (`t11ca2600`, 2,000 seeded NDRs). Key is in `.dev.vars`; the ACL grants only the current user R/W. | Never printed, and a scan finds it in no other file |
| Live API behavior | **All 12 documented routes exercised** except webhook delivery | `tms-sandbox-verification.md` |

## 2. Still unavailable
- Webhook delivery payload, signature and retry behavior. This needs a deployed endpoint we control.
- A `DELIVERED` transition in the sandbox. Not observed yet; recheck after the booked dates.
- Server-side Sunday rejection inside the 3-day window. Not observable this week; retest Thu–Sat.
- Idempotency-key retention.
- An LLM API key. None is configured, so live model behavior, latency and Indic token cost are unverified.
- Exotel account, enablement and KYC; a GPU host.
- The organizers' original requirement text (M1–M6, G1–G2, bonus). Only the owner's restatement is available.

## 3. Independently verified dataset statistics [CALC]
All figures in the earlier audit are confirmed. Key additions:
- The sandbox seed equals the pack record for record, except for IDs and a constant time shift.
- **Dialogue shape:** turn 1 always carries the intent and data, and the final turn is always a bare "yes, correct". So the agent must answer turn 1 with one yes/no readback.
- The `STOP` token appears in 15 opt-outs **and in 4 abuse cases**.
- 11 hi/ta conversations are written in Latin script, and 12 mix scripts.
- Gold address values appear verbatim in the customer text (55/55) and use a small set of cue words per language.
- **Sunday exposure:** if a conversation starts on a Friday or Saturday (IST), 50 or 47 of the 97 reattempt gold labels land on a Sunday.
- The 21 `no_reply` cases cannot be driven through the evaluator API.
- There are only 140 distinct turn texts, so overfitting is a real risk.
- No valid-format unserviceable PIN exists in the gold set.

## 4. TMS: routes and observed schemas [LIVE]
- **NDR envelope:** `{data[], page, per_page, total, next_page:int|null}`. Single-AWB lookups add `status: open|closed`.
- **Shipment:** `{awb, brand, status, payment_mode, cod_amount, address, next_attempt{date,slot}|null, opted_out, timeline[{at,event,detail}], payment_link?}`.
- **Pincode:** `{pincode, valid, serviceable}`.
- **Errors:** `{error:{code,message}}`.
- **Rate limit:** the 31st call got a 429 with integer `Retry-After`; 5xx responses count toward the limit.
- **Flakiness:** random fast 500s on roughly 9% of reads.
- `per_page` is capped at 50. Unknown `status` returns an empty list. An unknown AWB returns an empty list on `/ndr` and a 404 on `/shipments`.
- **Status effects:** reattempt and RTO writes close the NDR. Address, prepaid and opt-out writes leave it open.

Full detail is in `tms-sandbox-verification.md`.

## 5. Idempotency findings [LIVE]
1. Same key with the same body replays the original result and sets the `Idempotent-Replay: true` header.
2. **Same key with a different body silently replays the original result.** The new payload is dropped with no error.
3. **A new key overwrites an existing reattempt**, so the TMS does not prevent double-booking.
4. A write with no key is accepted and not deduplicated.
5. **The TMS allows a reattempt after RTO**, and returns 409 for writes after opt-out.

**[PROP] rules:**
- Bind each key to a canonical payload hash in the ledger.
- Read the shipment before every write and refuse when `next_attempt` is already set or the status is not `NDR`. A change needs explicit customer re-confirmation and a new action version.
- Never write after RTO or opt-out.
- Always send a key.

## 6. Privacy decision (Q-P1) [SRC → PROP]
**Requirement:**
- The brief says: "no customer phone numbers **or addresses** in third-party AI logs."
- The kickoff adds: "don't send customer numbers to ChatGPT."

This names addresses explicitly, which is **stricter** than generic PII masking. Customer-typed address text is still an address. **Decision: no address text, PIN, phone or name ever reaches a third-party LLM.** This applies even under no-training terms, and the requirement is not weakened.

**Architecture: six separated layers.**

1. **Sensitive-data extraction** (deterministic, in our Worker):
   - It runs before anything else on every inbound message.
   - It detects phone numbers (10-digit / +91), PINs (5–7 digit runs), AWB-like tokens and emails.
   - **State-directed capture:** when the conversation state is `collecting_address`, the message is parsed by a per-language cue grammar. The cues are "near / landmark / ke paas / के पास / அருகில் / pincode / pin / पिनकोड / பின்கோடு", plus comma segmentation. This splits it into `line1`, `landmark` and `pin`. On the gold templates the cues cover 55/55 cases [CALC].
   - **If the grammar is not confident**, the bot asks for one field at a time ("Please send only your house/flat number and street"). The whole reply is captured as that field, so no LLM is involved.
   - All extracted values become typed placeholders: `⟨LINE1⟩`, `⟨LANDMARK⟩`, `⟨PIN⟩`, `⟨PHONE⟩`.
2. **Intent detection:** the LLM receives only the placeholder-masked text plus the case context (reason code, state, language). It returns `{intent, language, script, day_ref, slot, fields: {line1:"⟨LINE1⟩", …}, confidence}`. A deterministic pre-classifier handles whole-message `STOP`, empty or duplicate messages, and clear yes/no confirmations without the LLM.
3. **Policy validation:** a pure function over the vault values (date window in IST, Sunday, slot, PIN syntax, TMS serviceability through the limiter, state guards, brand config).
4. **LLM interaction:** an outbound guard re-scans every request body for unmasked phone, PIN or address patterns and **fails closed**: the turn falls back to rules or templates and nothing is sent. LLM calls are logged as metadata only (model, tokens, latency, intent).
5. **Address storage:** the vault values live in D1, field-encrypted with AES-GCM under a Worker secret. The console reveals them only to authorized roles, and each reveal is audited. Logs record only `has_line1: true` and similar flags. The TMS timeline `ADDRESS_UPDATED.detail` contains the address, so it is masked before being stored in our timeline.
6. **Customer-visible responses:** readbacks and confirmations come from **templates in 4 languages and scripts**, filled locally from the vault after any LLM call. The LLM never writes text that contains an address.

## 7. STOP opt-out scope [SRC + LIVE → PROP]
**What the sources and the sandbox show:**
- **The brief and kickoff** say STOP applies to the *customer*: "must not be messaged again" and "never message them again".
- **The TMS opt-out is per shipment** [LIVE]: seed #1, which shares the phone number, stayed `opted_out:false`.
- **Sandbox-created NDRs all reuse seed #1's phone number** [LIVE]. If the evaluator creates its NDRs the same way, opting out a phone number would silence every later evaluator conversation on that key.

**[PROP], pending owner approval:**
- **Production behavior:** a STOP writes a contact-level suppression keyed by (tenant, brand, phone-HMAC), and opt-out is called for the current AWB. The suppression blocks the reminder, voice and any new conversation to that contact. TMS opt-out for the contact's other open AWBs is written as they are encountered.
- **Configuration:** `optout_scope = contact | shipment` per tenant, defaulting to `contact`.
- **Evaluator tenants** (keys that arrive through `/api/eval/*`) default to `shipment` scope, which matches the TMS's own semantics. This is documented openly in the README and the console. It is **not** presented as the brief's rule.
- **Either scope:** the confirmation is sent once, and nothing more is ever sent on that conversation.

Not confirmed: the source never states brand vs global scope.

## 8. Evaluator key storage [PROP]
- `/messages` carries no key, so the key from `/conversations` must persist with the conversation.
- **Storage:** encrypt the key with AES-GCM (Worker secret `TMS_KEY_ENC_SECRET`) in the conversation's tenant row.
- **Tenant identity:** `HMAC-SHA256(secret, key)`, which also names the per-key limiter.
- **Lifetime:** a TTL of 7 days.
- **Never:** in logs, responses, the frontend, Durable Object names or error text.
- **Conversation IDs:** random 128-bit values. They are the bearer capability for `/messages`, so the route is also rate-limited per IP and per ID.
- **Isolation:** every TMS call for a conversation uses only that conversation's tenant key. Cases, suppressions and limiters are tenant-scoped.

## 9. Security findings
- **Secrets:** the key is in `.dev.vars` (owner-only ACL), and a full-text scan finds it in no other file or capture.
- **`.gitignore` verified with `git check-ignore`:** it ignores `.env`, `.env.*`, `.dev.vars`, `secrets/`, `data/raw/**` and the pack ZIP. It tracks `.env.example`, `docs/`, `scripts/`, `data/fixtures/` and the two analysis ZIPs, which contain no PII.
- **Not a git repo yet:** initialize it in Stage 1, then run `git status` and a secret scan before the first commit.
- **Raw TMS captures** (127 files) contain seeded customer fields and live only in `data/raw/tms_captures/`, which is ignored.
- **Webhook side effect:** `POST /v1/webhooks` accepts any body, so our two validation probes registered a non-functional placeholder (`{}` / `not-a-url`) on the isolated tenant. It will be replaced on real registration (replacement semantics [UNK]).
- **Brand names:** the dataset uses real Indian D2C brand names. In the UI, show them only as dataset labels, use no logos or brand styling, and put a "synthetic pilot data" notice on screen.
- **Unvalidated TMS inputs:** an unknown `status` filter and webhook bodies are accepted silently. Our client must validate everything it sends.

## 10. Hosting, LLM and voice recommendations
- **Hosting [DOC → PROP]:**
  - Cloudflare Workers + D1 + Durable Objects (limiter that reserves slots, conversation actors, alarms) + one Cron Trigger + static assets.
  - Write only changed rows to D1.
  - Full reconcile every 15 min, plus webhook-triggered lookups and light incremental checks.
  - Neon is rejected: the free tier's 100 CU-h is exhausted by polling.
  - The risk to measure on Day 2 is the 10 ms CPU limit; the fallback is $5/month Workers Paid. Sources and calculations: `provider-and-voice-research.md` §1.
- **LLM [DOC → PROP]:**
  - Primary: `claude-haiku-5-5`, about $0.0017 per 6-turn conversation at list price, structured outputs GA, no training on API data.
  - Fallback: `gemini-3.8-flash` on the paid tier only.
  - Requires a paid key (≥ $5). There is a rule-based or mock mode for no-key development.
- **Voice [DOC → PROP]:**
  - A labelled simulation of the Exotel stream protocol.
  - Live calls are blocked on Exotel business KYC, feature enablement and a GPU.

## 11. Updated assumptions and unresolved issues
**Superseded by evidence:**
- C1 (payment link): the TMS returns `payment_link` and logs `PAYMENT_LINK_SENT`.
- C2 (provenance of the TMS docs): resolved.
- C4 (address fields): the TMS accepts a null landmark, but the kickoff requires one, so we still collect it.
- C11: backed by computation.
- Q-T1, T2, T4, T5, T6, T9, T11 and T12 (window part): resolved.
- Q-B4: per-shipment at the TMS; see §7.
- Q-P1: decided strictly; see §6.

**New engineering rules [PROP]:**
- The readback is a single yes/no question that also contains the "not ordered" clarification.
- STOP only as a whole message; embedded "stop" goes to the classifier.
- Reply in the customer's script.
- Double-booking and state guards are enforced by us.
- Polling cadence as in §10.

**Owner decisions needed:**
- **D-1** Approve the strict privacy architecture (§6). Default: approved as written.
- **D-2** Approve the opt-out scope policy (§7): contact for production, shipment for evaluator tenants.
- **D-3** Approve Cloudflare Workers (free) and create a Cloudflare account by Stage 2. Approve the $5 Workers Paid fallback if the CPU measurement fails.
- **D-4** Purchase or supply an Anthropic API key (≥ $5 credit) before Stage 4, or name an alternative.

**Still unknown:**
- The webhook contract.
- The delivered transition, which decides whether rescue can be measured.
- Idempotency retention.
- Server-side Sunday enforcement.
- Whether new NDRs append to the end of the open list.
- The evaluator's timeout and concurrency.
- Exotel trial streaming.

## 12. Stage 1 prerequisites
| Prerequisite | Status |
|---|---|
| Raw pilot pack and verified statistics | ✅ |
| Live TMS contract and sanitized schemas | ✅ (webhook pending) |
| Sandbox key, stored securely | ✅ |
| Hosting choice researched | ✅ (owner approval D-3) |
| Privacy and opt-out architecture | ✅ proposed (D-1, D-2) |
| LLM key | Not needed for Stage 1 (needed by Stage 4, D-4) |
| `git init` + `.env.example` + README + CLAUDE.md | Stage 1, task 1 |

Clarifications to the acceptance criteria are in `acceptance-criteria-addendum-stage-0.5.md`. The Stage 0 deliverables are preserved unchanged.
