# Architecture (Stage 0 proposal; to be finalized in Stage 1)

## 1. Principles
1. **The LLM proposes; deterministic code decides and acts.** No model output reaches the TMS without going through the policy engine and the action ledger.
2. **Every side effect is durable before it happens and verified after.** That means a ledger row written before the call, a stable idempotency key, and a read-after-write check.
3. **Coordination is per key and per conversation.** One rate-limit gate per TMS key, and one serialized actor per conversation. This handles rate limits, races, takeover and STOP.
4. **PII stays at the edge of the system.** It is masked before the LLM, absent from logs, and inserted into replies by templates after generation.
5. **This is a five-day build on free-tier hosting.** No Neo4j, Kafka, Redis or vector database: nothing in the problem needs graph queries, streaming or semantic retrieval.

## 2. Components and responsibilities

| Component | Responsibility | Must never |
|---|---|---|
| **HTTP API** (one edge app) | Routes: `/api/eval/*` (flag-gated), `/api/chat/*` (signed link), `/api/console/*` (authenticated), `/webhooks/tms`, and static SPA assets. Validates schemas. | Call the TMS directly; log bodies |
| **TMS adapter** | The *only* TMS client. Bearer auth, request IDs, tolerant parsing into typed domain objects, error classification (retryable / terminal / uncertain), redacted errors. | Retry on its own outside the gate; invent fields |
| **KeyGate** (one coordinator per key fingerprint) | Shared token bucket (24/min target, 30 hard). Honors `Retry-After` pauses. Priority queue: interactive write/verify > eval lookup > pincode > poll. Records wait times and 429 counts. | Hold the raw key in logs or state |
| **Ingestion** | A scheduled poll of open NDRs, all pages, with the checkpoint committed after durable processing. Closed-NDR and shipment reconciliation for outcomes. A webhook receiver that only *triggers* an `?awb=` lookup (its authentication is unknown, Q-T7). | Create a case from an unverified webhook body |
| **Case store** | Cases keyed by unique (tenant, ndr_id) and (tenant, awb), event source and receipt time, the poll checkpoint, case status. | |
| **ConversationActor** (one per case) | Serializes all turns for a case (customer, operator, reminder timer, voice). Owns the takeover lock and the reminder alarm. Checks suppression immediately before every send. | Run two turns concurrently |
| **Conversation orchestrator** | A state machine per reason (§4). Calls the LLM for intent, field extraction and language detection, getting **typed proposals** back. Asks for confirmation. Chooses the reply. | Perform side effects |
| **Policy engine** (pure library) | Date/slot window in IST, Sunday exclusion, PIN syntax, serviceability result interpretation, brand-enabled actions, `attempt_no` eligibility, RTO confirmation rule, invalid-attempt limits, STOP precedence. | Depend on the LLM or the network |
| **Action executor + ledger** | Statuses `pending → in_flight → verified / unknown / failed / cancelled / needs_human_review`. Key `ndr:<case>:<action>:<version>`. Reconciles on uncertainty. Field-level verifiers per action. | Mint a new key for a retry |
| **Output guard** | Blocks refund/discount/free-delivery/cashback promises (multilingual lexicon + LLM-output check); blocks raw PII in LLM-drafted text; blocks any send to a suppressed contact. Falls back to a safe template. | Be bypassed by operator sends (suppression still applies) |
| **Reply composer** | Vetted templates in 4 languages for confirmations, opt-out, closure and reminders, with typed values inserted *after* generation. LLM-drafted text only for clarifications and redirects. | Let the LLM restate addresses or phones |
| **Timeline** | Append-only events (message refs, classification, validation, ledger transitions, verification evidence, reminder, takeover/release, operator action, delivery outcome). | Be updated or deleted |
| **Brand config** | Schema-validated data: tone, languages, enabled actions, reminder delay, same-day cut-off, serviceability behavior, eligibility. | Be duplicated as prompt strings |
| **Customer chat SPA** | WhatsApp-style web chat that opens from a signed, expiring, shipment-scoped link. Offers a structured address form and date/slot pickers as an alternative to free text. | Expose other shipments |
| **Ops console SPA** | Queue, filters, case view, timeline, takeover/release, operator actions, metrics. PII masked by default. | Show unmasked PII without a role and an audit entry |
| **Eval harness** (offline CLI) | Replays gold and synthetic suites against the eval API and writes aggregate reports (`evaluation-plan.md`). | Print raw customer text |
| **Voice adapter** (bonus) | A `VoiceProvider` interface. It feeds recognized turns into the same ConversationActor. | Bypass STOP, takeover or policy |

## 3. Data model (outline; detailed in Stage 1)
`tenants` (key fingerprint, encrypted key, kind = deployment|eval) · `brands`, `brand_configs` · `ndr_events` (raw event JSON, received_at, source = poll|webhook|lookup; unique tenant+ndr_id) · `poll_checkpoints` · `cases` (status, reason, language, script, attempt_no, assigned/takeover state) · `conversations`, `messages` (direction, body, masked_body, channel status) · `suppressions` (tenant, contact_hash, scope, created_at; unique) · `action_ledger` (unique tenant+case+action_type+version; idempotency_key; payload; status; attempts; verification evidence) · `timeline_events` (append-only) · `llm_calls` (model, tokens, cost, latency; no bodies) · `operators`, `audit_log`.

Contacts are matched by a salted HMAC of the normalized phone number, so suppression works without exposing the number.

## 4. Conversation state machine (common skeleton)
`opened → awaiting_reply → (classify) → collecting_fields → confirming → executing → verified_closed | escalated | closed_polite | opted_out | rto_confirmed`

Branches that apply in any state, highest precedence first:
1. STOP
2. human takeover
3. abuse
4. discount demand
5. off-topic
6. reminder timer

Reason-specific `collecting_fields` steps follow the table in `implementation_contract.md`.

## 5. Data flow

```mermaid
flowchart LR
  TMS[(Dellivery TMS)]
  subgraph App
    Cron[Scheduled poll] --> Ingest
    WH[/webhooks/tms/] -->|trigger awb lookup| Ingest
    Ingest --> Store[(Case store / SQL DB)]
    Eval[/api/eval/*/] --> Actor
    Chat[/api/chat/*/] --> Actor
    Console[/api/console/*/] --> Actor
    Actor[ConversationActor per case] --> Orch[Orchestrator]
    Orch -->|masked text| LLM[(LLM API)]
    Orch --> Policy[Policy engine]
    Policy --> Exec[Action executor + ledger]
    Exec --> Gate[KeyGate per key]
    Ingest --> Gate
    Gate --> Adapter[TMS adapter] --> TMS
    Exec --> Store
    Actor --> Guard[Output guard + reply composer]
    Store --> Timeline[Timeline / metrics]
  end
```

**Turn sequence for `/messages`:**
1. Load the actor and check the case is open.
2. Suppressed? Return `[]`.
3. Takeover active? Persist the message and return `[]`, or a holding note (Q-E3).
4. Deterministic STOP check.
5. Duplicate-message check.
6. Mask PII and call the LLM for a proposal (intent, fields, language).
7. Policy validation, including the pincode check through the gate if needed.
8. If the customer has just confirmed: write the ledger `pending` row, then gate → write → gate → read shipment → verify.
9. Compose the reply, then run the output guard.
10. Persist the message and timeline, then respond.

Every step runs inside the actor, so a takeover or STOP arriving mid-turn is seen before the send.

## 6. Reliability and security boundaries

**Trust zones:**
- Customer text and LLM output are **untrusted**.
- TMS responses are **validated** but treated as authoritative for state.
- Operators are **authenticated**.
- The evaluator is a **key-bearing client**.

**Reliability:**
- Shared per-key gate.
- Bounded exponential backoff with jitter.
- `Retry-After` honored.
- Ledger reconciliation on `unknown`.
- Poll checkpoints committed after processing, with overlapping polls and unique constraints.
- A dead-letter state (`needs_human_review`) instead of silent failure.

**Secrets:**
- Kept in host secret storage: `TMS_API_KEY` (deployment tenant), `TMS_KEY_ENC_SECRET` (encrypts eval keys at rest), `CHAT_LINK_SECRET` (HMAC for chat links), `LLM_API_KEY`, console auth secret.
- `TMS_BASE_URL` and `EVAL_API_ENABLED` are configuration.

**Logging:** structured logs carry IDs, reason codes, statuses, durations and counts, and nothing else. A PII regex scrubber runs as a last line of defense, and a test asserts on it.

**Address privacy (C9 / Q-P1), proposed default:**
1. The chat SPA collects the address through a structured form, so it never goes to the LLM.
2. For free text (eval API), deterministic extractors pull the PIN (`\b\d{5,7}\b`), the house number and landmark cue words ("near", "ke paas", "के पास", "அருகில்", "opp").
3. The LLM sees the message with digits and phone numbers tokenized, and with the line1/landmark spans tokenized where the extractor found them. It returns intent and *which token holds which field*.
4. Values are substituted back locally.

If the owner approves sending masked fragments (Q-P1), the LLM may see residual address words but never phone numbers or PINs.

## 7. External integrations
| Integration | Use | Status |
|---|---|---|
| Dellivery TMS sandbox | All NDR, shipment, write, pincode, webhook and sandbox-NDR calls | Routes known. Responses unverified (Q-T1–T12). |
| LLM API | Intent, extraction, language detection, drafting | Provider and model to confirm (M-4). Recommendation: the smallest capable Claude model (Haiku class) for every turn, with a larger model only for low-confidence escalation if the eval shows a gain. Temperature 0, tool or structured output. |
| Voice (bonus) | Outbound call after the reminder | Exotel AgentStream + Indic ASR/TTS per [VOICE]. Needs credentials, KYC and a GPU host. Kept outside the core runtime. |

## 8. Hosting (recommendation, not yet decided)

**Recommended: Cloudflare Workers**, with static assets for both SPAs, D1 (SQLite) for the store, Durable Objects (SQLite-backed) for KeyGate and ConversationActor, DO alarms for reminders, and a Cron Trigger for polling. All TypeScript, one deploy.

*Why:* it matches the per-key/per-conversation coordination needs exactly. Its global single-instance actors give a correct shared limiter without Redis. It has a free HTTPS URL. And the `.dev.vars` and "Worker instances" hints in the brief and spec point this way.

*Constraints to verify before Stage 1 is frozen:*
- the current Workers Free CPU-time limit per invocation (historically 10 ms; LLM JSON parsing should fit, but this must be measured);
- whether Durable Objects are available on the free plan;
- D1 limits;
- the cron minimum interval;
- outbound subrequest limits per invocation.

If the CPU limit bites, the fallback is the Workers Paid entry tier, which needs owner approval.

*Alternative:* a Node service (Fastify) with Postgres on a free managed tier. It is simpler for long synchronous requests, but the limiter and reminders then need DB advisory locks and a job table, and free tiers often sleep (bad for cron and webhooks).

## 9. Unresolved decisions
1. Hosting platform (§8). Owner decision; recommendation is Cloudflare.
2. LLM provider and model; price table for cost metrics (M-4).
3. Address privacy approach (Q-P1).
4. Console authentication: shared-secret session vs an access proxy (e.g. Cloudflare Access). Recommendation: an access proxy if it is available free; otherwise a signed session with two roles.
5. Opt-out scope (Q-B4); reminder delay default (Q-B1).
6. Monorepo layout and test framework (Stage 1).
