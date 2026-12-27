# Architecture as built in Stage 1

This describes the code that exists now. `architecture.md` (Stage 0) remains the target design. Decisions are in `stage-1-decisions.md`.

## Core rule

The LLM proposes language and a non-sensitive intent. Deterministic code decides every action. Nothing reaches the TMS except through `ActionExecutor`, which goes through the policy guards and the ledger.

```
customer text
  │
  ├─ standalone STOP / NL opt-out ──► local suppression (D1 customer_opt_outs, before the turn lease) ──► TMS opt-out via executor
  ├─ call-only / time-bound wish ──► contact_preferences (no_call | hold); the rest of the message is a normal turn
  │
  ├─ privacy/extract (deterministic) ──► vault {token → value}   (never leaves the Worker)
  │        │
  │        └─ sanitized text ("…⟦LINE1_1⟧, near ⟦LANDMARK_1⟧, pincode ⟦PIN_1⟧")
  │                 │
  │                 ▼
  │           LlmGateway ── llm-guard (fail closed) ──► LlmProvider (mock | Haiku 5.5 in Stage 4)
  │                 │                                          │
  │                 ◄──────── RecoveryProposal (strict: intent, lang, day/slot, token refs) ◄──┘
  ▼
intent checks (domain/conversation/intent.ts, concession.ts; Stage 4, D4-9): a discount/refund demand is declined;
  an insult is not an opt-out and does not hide a real request; an unexplained handoff is asked about once
  ▼
explicit day/slot words (domain/conversation/temporal.ts; Stage 4, D4-4 revised): explicit → code decides;
  ambiguous → ask; unrecognised → the proposal's day/slot
  ▼
policy (IST window, Sunday, slots, 6-digit PIN, TMS serviceability, brand-enabled actions)
  ▼
ONE yes/no readback (templates render values locally)
  ▼ bare "yes"
ActionExecutor: lock(AWB) → fresh read → guards → ledger row (key ⇐ payload hash) → write
               → uncertain? read before retry (same key) → verify the effect on a fresh read
  ▼
verified → "Done…" | otherwise an honest "couldn't confirm yet" + hand-off
```

## Modules

| Module (target) | Stage 1 code | Status |
|---|---|---|
| API / routing | `src/worker/index.ts`, `routes/eval.ts` | health, ready, eval routes gated (501) |
| NDR ingestion | contracts only (`shared/contracts/tms.ts`, `domain.ts` `NdrEvent`) | Stage 2 |
| TMS adapter (only TMS caller) | `src/tms/port.ts` (interface + route map); `test/support/fake-tms.ts` | HTTP adapter in Stage 2 |
| Domain / case management | D1 schema (`ndr_cases`, `shipments`) | Stage 3 |
| Conversation orchestration | `domain/conversation/engine.ts`, `temporal.ts`, `concession.ts`, `intent.ts` (Stage 4), `confirm.ts`, `language.ts`, `turn-lock.ts` | working library |
| Sensitive-data processing | `domain/privacy/extract.ts`, `crypto.ts`, `llm-guard.ts` | working library |
| Policy engine | `domain/policy/reattempt.ts`, `stop.ts`, `action-guards.ts` | working library |
| Action ledger | `domain/ledger/idempotency.ts`, `ledger.ts` (port + in-memory), `executor.ts` | D1 implementation in Stage 2 |
| Timeline | D1 `shipment_timeline` (append-only), `TimelineEventSchema` | writers in Stage 3 |
| Scheduler | `domain/scheduler/reminder.ts`, `ConversationActor` alarm | alarm is a no-op recorder |
| Brand config | `shared/contracts/brand.ts`, D1 `brand_configs` | defaults only |
| Customer chat / Ops console | `src/web` status page | Stages 5 / 6 |
| Evaluation API | `routes/eval.ts` + `shared/contracts/eval.ts` | contract + validation only |
| AI provider adapter | `ai/provider.ts`, `gateway.ts`, `mock-provider.ts` | mock only |
| Voice adapter | `voice/port.ts` | interfaces only |
| Logging | `domain/logging/logger.ts` | key deny-list + value scrubbing |

## Durable Objects

| Class | RPC methods | Persistent state |
|---|---|---|
| `TmsKeyGate` | `reserve(priority, now?) → {at, waitMs}`, `pause(retryAfterSeconds, now?)` | limiter reservations, pause-until |
| `ConversationActor` | `beginAgentTurn()`, `canAgentSend(token)`, `takeover(op)`, `release(op)`, `lockState()`, `scheduleTimer(kind, dueAt)`, `cancelTimer()`, `timerState()`, `alarm()` | lock epoch / holder, one timer |

## D1 (`migrations/0001_initial.sql`, 18 tables)

| Area | Tables |
|---|---|
| Tenancy | `tenants`, `tms_credentials`, `brands`, `brand_configs`, `users` |
| Customers | `customers`, `customer_identifiers` |
| Shipments | `shipments`, `ndr_cases` |
| Conversations | `conversations`, `messages` |
| Ledger | `shipment_actions` |
| Record | `shipment_timeline`, `audit_events` |
| Suppression | `customer_opt_outs` |
| Contact preferences (no calls, hold until) | `contact_preferences` (migration 0006, `docs/contact-policy.md`) |
| Operations | `reminder_jobs`, `polling_checkpoints`, `cost_events` |

**Constraint highlights.**
- Composite `(tenant_id, id)` foreign keys keep every reference inside one tenant.
- `UNIQUE(tenant_id, awb)`; `UNIQUE(tenant_id, ndr_id)` deduplicates NDR events.
- Idempotency: `UNIQUE(tenant_id, idempotency_key)` plus an immutability trigger on key and hash.
- Partial uniques: one active reattempt per shipment, and one unresolved action per shipment (opt-out excepted).
- Triggers stop any write after RTO or opt-out (operators included since migration 0006), and make final statuses final.
- `ActionExecutor` asks `ActionLedger.optedOut` immediately before every TMS write, retries and cron recovery included.
- Timeline and audit tables are append-only.
- Sensitive columns accept only `v1.` ciphertext; identity columns are 64-hex HMACs.
- Shipment-scoped opt-out is allowed only for evaluator tenants.
- `reminder_count ≤ 1` and `UNIQUE(conversation, kind)` on reminder jobs; one active conversation per case.

## Tests

| Suite | Files | What it proves |
|---|---|---|
| unit (Node) | `test/unit/*.test.ts` | Policy, privacy, ledger and executor (incl. lost-response), engine gold behaviour, coordination |
| workers (workerd + local D1) | `test/workers/*.test.ts` | Migrations, every constraint and trigger, tenant isolation, API contract and gate, DO races |
| eval (Node) | `test/eval/*.eval.test.ts` | 300 gold × 3 clocks (local data only), synthetic smoke, held-out paraphrases, timing |
| e2e (Playwright) | `test/e2e/health.spec.ts` | SPA + Worker under `wrangler dev` with placeholder config |
