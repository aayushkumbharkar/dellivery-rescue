# Stage 1 decisions (locked 2026-12-23)

The owner made decisions D-1 to D-4 at the start of Stage 1. This file records them, says where each is enforced in code, and names the test that proves it. Anything marked **[ASSUMPTION]** is a Stage 1 choice the owner has not decided; each is reversible and listed for review.

## D-1 Strict address privacy

**Decision.** No customer name, phone, address, landmark or pincode may reach the external AI.

**Pipeline.** inbound text → deterministic local extraction → protected values in a per-turn vault → tokenized text such as `⟦LINE1_1⟧`, `⟦PIN_1⟧` → the model (sanitized text only) proposes an intent → deterministic policy validates → templates render personal details locally.

| Rule | Where | Proof |
|---|---|---|
| Extraction is deterministic. The LLM is never used for it. | `src/domain/privacy/extract.ts` (cue grammar: near / landmark / के पास / ke paas / அருகில் / pincode / पिनकोड / பின்கோடு) | `test/unit/privacy-extraction.test.ts` |
| Uncertain address-like text is **withheld**, never forwarded. The customer is asked for structured fields (line1 → landmark → pincode). | `extract.ts` `requiresStructuredCapture`, `engine.ts` `askNextAddressField` | `conversation-engine.test.ts` "uncertain multilingual address -> model NOT called" |
| No raw-forwarding fallback. If the provider fails, a local deterministic classifier runs over the **sanitized** text. | `src/ai/gateway.ts`, `engine.ts` | `privacy-boundary.test.ts` |
| Fail-closed outbound guard: known values, any 5+ digit run, phone shapes and emails block the call. | `src/domain/privacy/llm-guard.ts` | `privacy-boundary.test.ts` "if sanitization were bypassed, the gateway blocks the call" |
| Logs never carry PII or message bodies. | `src/domain/logging/logger.ts` | `privacy-boundary.test.ts` "logger never emits PII" |
| Across all 300 gold conversations, no gold or protected value appears in any model request. | `eval/runner.ts` | `test/eval/gold.eval.test.ts`: 0 violations at 3 clocks |

## D-2 Opt-out scope

- **Production.** Scope is *contact*: tenant + brand + `HMAC(IDENTITY_HMAC_KEY, "contact:v1|tenant|brand|phone10")`. A plaintext phone is never used as a key. Local suppression is recorded **before** the TMS opt-out write and stops chat, reminders (checked when the reminder fires) and voice.
- **Evaluator mode.** Scope is *shipment*, and only when `EVAL_API_ENABLED=true` **and** the tenant kind is `evaluator`. D1 refuses a shipment-scoped row for a production tenant (trigger `customer_opt_outs_shipment_scope_evaluator_only`).
- **Gold STOP command.** Only a standalone message equal to `STOP` after trim and case normalization (`isStandaloneStop`). "…stop wasting my time" is abuse, not an opt-out. Proved by `stop-policy.test.ts` and the engine policy tests.
- **Natural-language opt-out** is a separate, explicitly tested policy (`detectNaturalLanguageOptOut`).
  - **[ASSUMPTION]** An explicit cessation phrase opts out immediately with a single confirmation, exactly like STOP.
  - Lexicon examples: "stop sending/messaging", "don't message me", "unsubscribe", "bhejna band karo", "message mat bhejo", "मैसेज मत भेजो", "மெசேஜ் அனுப்ப வேண்டாம்".
  - The alternative, a confirm-first question, would add a turn the gold case ("stop bhejna band karo" is 1 turn) does not have.
- After an opt-out the agent sends **nothing**, including to a later customer message. **[ASSUMPTION]** Re-subscription is out of scope until an owner-defined flow exists.

**Addendum, 2026-12-27 (owner decisions; they win over the text above).** Details: `contact-policy.md`.
- A separate STOP at the end of a message, with or without punctuation, is a global opt-out too. `isStandaloneStop` is unchanged and stays the gold command.
- "Stop, don't call me" is a call preference, not an opt-out; a refusal of both calls and messages is a global opt-out.
- A production opt-out without a known phone is stored at tenant + shipment scope. Migration `0006` replaces the evaluator-only trigger: D1 now refuses a production row with shipment scope only if it carries a contact. Evaluator isolation is unchanged.
- Exactly one confirmation follows a stored opt-out, also during a TMS outage or a takeover, and in a closed or finished chat, where nothing else happens (no TMS call either). If it cannot be stored, nothing is confirmed.
- A time-bound hold ends at its time or by an explicit change, not because the customer writes again.

## D-3 Hosting

- **Stack.** Cloudflare Workers (Hono 5) + D1 (authoritative) + SQLite-backed Durable Objects + Cron, a React 19 + Vite 8 SPA served as Worker static assets, Vitest 4 with `@cloudflare/vitest-plugin`, and Playwright.
- **Plan.** Free. Nothing is provisioned remotely: `wrangler.jsonc` has no `database_id`, and no deploy has been run.
- **No external databases.** No Neon, Redis or Neo4j.
- **Paid fallback.** The $5 Workers Paid plan is used only if measured CPU proves Free inadequate, and only with explicit approval at the deployment stage. Stage 1 measurement: pure pipeline p95 = 0.33 ms per turn (Node proxy; see the Stage 1 report).

**Durable Object ownership.** DOs coordinate only and are never a competing source of truth:

| Object | Key | Owns | Does **not** own |
|---|---|---|---|
| `TmsKeyGate` | `idFromName(HMAC fingerprint of TMS key)`; the key itself never reaches the DO | Rolling request budget (24/min target, live cap 30) with an interactive reserve (25% of the budget, kept free of background polling); the 429 `Retry-After` pause shared by every caller of that key. Reserve-and-return: callers wait outside the DO. | Any business state |
| `ConversationActor` | `idFromName(conversationId)` | Serialized turns; takeover lock epoch (`TurnLock`); one durable timer (reminder → escalation), idempotent on alarm retry | Messages, actions, conversation state, `reminder_jobs` (all D1) |

Per-AWB write serialization is enforced twice: by the executor's per-shipment lock (production: within the conversation's DO turn) and by the D1 partial unique index `shipment_actions_one_in_flight`.

## D-4 AI provider

- **Primary candidate.** Claude Haiku 5.5 (`claude-haiku-5-5`) behind `LlmProvider` (`src/ai/provider.ts`). The model ID is in `wrangler.jsonc` `LLM_MODEL`. Pricing will be re-verified in Stage 4 before any cost claim.
- **Stage 1** uses `MockProvider` only: deterministic, no key, no network. `LLM_PROVIDER=mock`.
- **The model proposes; code decides.** `RecoveryProposal` is a strict schema of intent + language + day/slot + token references. It holds no free text and no values.
- **Secrets.** `.dev.vars` is never read, printed or exposed by tooling or tests. Tests use `test/workers/wrangler.test.jsonc` (no `.dev.vars` nearby) and `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false`. Local smoke runs use `--env-file .env.example`. The owner adds `ANTHROPIC_API_KEY` before Stage 4.
- **No paid Gemini fallback.**

## Voice (bonus)

Telephony, ASR and TTS are separate interfaces (`src/voice/port.ts`), each with a `simulated` flag and the label `SIMULATED VOICE — no real call was placed`. There are no implementations, GPUs or subscriptions in Stage 1. Voice is subject to the same suppression check.

## TMS invariants (enforced locally because the live TMS does not)

| Invariant | App layer | D1 layer |
|---|---|---|
| Idempotency key bound to the canonical payload hash; same key + different payload rejected **before** any call | `ledger.assertBinding`, `deriveIdempotencyKey` (one stable key per logical action, reused on every retry) | `UNIQUE(tenant_id, idempotency_key)` + `shipment_actions_identity_immutable` trigger |
| At most one active or verified reattempt per AWB | guard `REATTEMPT_ALREADY_ACTIVE` | partial unique `shipment_actions_one_active_reattempt` |
| Booking already present (made outside our ledger) → human review, never overwritten | guard `BOOKING_CHANGE_REQUIRES_HUMAN` | — |
| No mutation after a verified RTO | guard `RTO_TERMINAL` | triggers `shipment_actions_no_write_after_rto`, `shipments_rto_terminal` |
| No write after a verified opt-out | guard `OPTED_OUT` | trigger `shipment_actions_no_write_after_opt_out` |
| Fresh read before every write (max age 30 s) | `ActionExecutor` → `evaluateWriteGuards` | — |
| An uncertain write (timeout / 5xx) is **read before retrying**, then retried with the same key only if the effect is absent; unresolved → `needs_human_review`, never claimed as done | `src/domain/ledger/executor.ts` | final-status trigger |
| `payment_link` is only ever the TMS value | `donePrepaid(link)` renders only `ExecuteResult.paymentLink` | — |

## Conversation contract

- **One readback.** Exactly one concise yes/no readback after the data turn. A write happens only after a bare confirmation (`confirm.ts`). Gold readback shape: 300/300.
- **Clarifying questions.** Only for a genuinely missing field (day, slot, address field, 6-digit PIN).
- **Language.** The reply follows the customer's detected language and script. Field-capture replies (an address line, a PIN) do not change the language.
- **Sunday.** A gold relative date that falls on Sunday is offered as the next permitted date in an explicit adjusted readback ("We don't deliver on Sunday. The next available day is Monday, 28 Dec…"). It is booked only after confirmation and never silently. The gold outcome (reattempt) is kept, and the normalized expected date is scored separately (`eval/gold.ts`).

## Other Stage 1 assumptions for review

1. **[ASSUMPTION]** The evaluator API routes exist and validate input, but return **501 NOT_IMPLEMENTED** in Stage 1. They are never reported as working.
2. **[ASSUMPTION]** Reattempt eligibility (`eligibleAttemptNumbers`) and the same-day offer cutoff (`sameDayOfferCutoffHourIst=14`) are configured but not applied in Stage 1. The gold set contains no "today" requests.
3. **[ASSUMPTION]** The gold eval sets the opener language to the gold language, standing in for the NDR's `preferred_language`. The pilot conversations have no AWB link to events.
4. **[ASSUMPTION]** The address write's `city` comes from the protected NDR record; customers never state a city in gold.
5. **[ASSUMPTION]** After a completed or closed conversation, a repeated bare yes/no gets no reply, and any other message gets a hand-off line.
6. **[ASSUMPTION]** Template wording in hi/hinglish/ta is a baseline that needs native-speaker review before pilot.

## Errata to Stage 0.5

See `pilot-pack-verification.md`, the "Stage 1 errata" section. In short:
- There is no romanized Hindi or Tamil in gold.
- There are no household-purchase mentions in gold.
- Script detection is "native script wins".

## Stage 2 addendum

Stage 2 corrected several rules above: opt-out scope of blocking, RTO vs opt-out, reattempt consumption, the shipment lifecycle and env loading. The corrections and the new [ASSUMPTION]s are in `docs/stage-2-decisions.md`. The table above is kept unchanged as the Stage 1 record; the Stage 2 document wins where they differ.
