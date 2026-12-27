# Architecture

The model proposes; deterministic code decides. D1 is the source of truth and Durable Objects only coordinate.

```mermaid
flowchart LR
  C[Customer chat] --> API[Hono API on Workers]
  O[Ops console] --> API
  E[Evaluator API] --> API
  Cron[Cron and webhooks] --> Ingest[NDR ingestion]
  API --> Conv[Conversation service]
  Conv -->|tokenized text| M[Model: mock by default]
  Conv --> Policy[Policy rules]
  Policy --> X[ActionExecutor and ledger]
  X --> Gate[Rate budget per TMS key]
  Ingest --> Gate
  Gate --> TMS[(TMS sandbox)]
  X -.demo tenant only.-> Sim[(Simulated TMS)]
  Conv --> D1[(D1)]
  X --> D1
  Ingest --> D1
```

## Components

| Component | Responsibility |
|---|---|
| `src/worker/routes` | Evaluator, chat, console, webhook and demo routes |
| `src/worker/conversations` | Eligibility, turns, reminders, takeover |
| `src/domain` | Policy, privacy, opt-out, ledger and date rules |
| `src/tms` | The TMS client: rate budget, read retries, idempotency keys |
| `src/worker/durable` | `TmsKeyGate` (budget per key), `ConversationActor` (takeover and timers) |
| `src/worker/demo` | `DemoTms`, the public demo's simulated TMS |
| `src/web` | Home page, customer chat, Ops console |

## Data model

A tenant has brands, customers, shipments and operators. A shipment has NDR cases (one per failed attempt); a case has conversations; a conversation has messages and at most one reminder. `shipment_actions` is the write ledger. `shipment_timeline` and `audit_events` are append-only. Foreign keys include the tenant.

## Conversation and TMS flow

1. Read the NDR and shipment, check eligibility, send the opener.
2. Check STOP first, then interpret the message and collect missing fields.
3. Read the plan back; only a bare yes executes it.
4. The executor locks the AWB, reads fresh state, applies the guards, records the action, rechecks consent, writes, and verifies with another read.
5. After an uncertain result it reads before any retry. What it cannot settle goes to a person.

## Model boundary

The model sees sanitized, tokenized text and returns a typed proposal. It cannot write to the TMS. Dates, Sundays, pincodes, opt-out, confirmation and promises are decided by code. The deployed provider is a deterministic mock.

## Security, privacy and consent

- Customer fields, messages and TMS keys are encrypted (AES-GCM); contacts are matched by HMAC.
- Chat links are signed and expire. Operators use hashed access keys and signed sessions; the tenant comes from the session.
- Demo guests sign in without a key as a temporary `ops_agent` of the demo tenant, for two hours. Tenant, role, age and `DEMO_ENABLED` are checked on every request. A Durable Object limits guest sessions and changes.
- The credential store refuses a real TMS key for the demo tenant, on writing and on reading.
- An opt-out is stored before any external action and checked before every write.
- Logs carry ids and codes, not messages or personal data.

## Trade-offs and limits

- D1 leases, not Durable Objects, protect a turn: more queries, but state survives a crash.
- The free plan's query budget means cron either recovers writes or polls in one run.
- The mock model is predictable but misses unusual phrasing.
- WhatsApp, SMS and telephony are not integrated. No live evaluator conversation with a valid key has been verified on this deployment.

More detail: [module map](docs/architecture-stage-1.md), [contact policy](docs/contact-policy.md).
