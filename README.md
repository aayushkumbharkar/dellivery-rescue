# Dellivery Rescue

AI-assisted resolution of failed deliveries (NDRs) for Dellivery: it reads NDRs from the TMS, agrees a fix with the customer in a multilingual chat (en / hi / hinglish / ta), writes the fix back to the TMS and verifies it, and hands everything else to an Ops console.

It runs on Cloudflare Workers, D1 and Durable Objects, with a Hono API and a React SPA in TypeScript.

## Live demo

**<https://dellivery-rescue.aayushkumbharkar53.workers.dev>**

- **Customer chat:** pick a delivery problem and a language on the home page. Each start creates a new synthetic shipment and opens its chat.
- **Ops console:** [`/console`](https://dellivery-rescue.aayushkumbharkar53.workers.dev/console). Choose **Open demo console** there or on the home page; no key is needed. You get your own temporary guest session for two hours.
- **Safe by construction:** demo cases live in their own tenant (`dellivery-demo`). Its TMS is a simulator inside the Worker, so nothing done there reaches a real TMS or a real customer. The language model is the deterministic mock.
- **What a guest can do:** read the masked synthetic cases, take over and release chats, reply, and run actions on the simulated TMS. A guest cannot see unmasked details, create chat links or reach another tenant.
- **Shared data:** other visitors may see and change the same synthetic cases and conversations. Do not enter real customer details.
- **Labelled as simulated:** the demo chat and console both say so. There, "verified" means read back from the simulator.

To try it: start a chat, ask for "tomorrow evening" (or another day if tomorrow is a Sunday), then open the demo console, find the same AWB, take the chat over, reply and release it.

This is a demo, not a validated production deployment.

### Evaluator API

**Enabled** on the live site. It uses the TMS key in the request, so confirmed actions are **real writes** to that TMS sandbox. The key is stored encrypted and never logged.

```bash
curl -X POST https://dellivery-rescue.aayushkumbharkar53.workers.dev/api/eval/conversations \
  -H "content-type: application/json" \
  -d '{"awb": "<AWB>", "tms_api_key": "<TMS_API_KEY>"}'
# {"conversation_id": "cv_...", "messages": [{"text": "..."}]}

curl -X POST https://dellivery-rescue.aayushkumbharkar53.workers.dev/api/eval/conversations/<conversation_id>/messages \
  -H "content-type: application/json" \
  -d '{"text": "tomorrow evening"}'
# {"messages": [{"text": "..."}]}
```

Errors are `{"error": {"code", "message"}}`: 400 invalid body, 401 key refused by the TMS, 404 unknown AWB or conversation.

## Status (2026-12-27)

| Stage | Scope | Status |
|---|---|---|
| 1 | Foundation: IST and policy rules, privacy pipeline, action ledger, evaluation harness | Implemented |
| 2 | TMS adapter, rate budget, NDR polling and webhook ingestion | Implemented |
| 3 | Case and conversation lifecycle, reminders, evaluator API | Implemented |
| 4 | Conversation intelligence: Workers AI behind deterministic rules | Implemented; the real model is **off by default** |
| 5 | Customer web chat over signed, expiring links | Implemented |
| 6 | Ops console | Implemented |
| 7 | Good-to-have and bonus work | **In progress, not complete** (see [Open work](#open-work)) |
| 8 | Hardening and validation of a deployment | Not started; a public demo is deployed ([above](#live-demo)) |

"Implemented" means built and covered by local tests. It has not been validated in production.

## What works

**Customer chat.** A web page opened through a signed, expiring link. It offers a structured address form and a stop button. Before any change is made, the customer gets one readback; only a bare "yes" executes it. Actions: new delivery attempt, address correction, switch to online payment, return to origin.

**Ops console.** Operator login with roles; case queue and case view with masked customer data (revealing it needs a reason and is audited); takeover and release; operator messages; operator actions through the same verified write path; chat start and link creation; metrics.

**TMS integration.**
- Reads and writes over HTTP with a rate budget per API key, retries for reads only, and an idempotency key on every write.
- The poller follows `next_page` until it is `null`. It saves its position in D1, so a scan resumes after a crash, a rate limit or an error. Page counts are never hardcoded; tests cover 2,000 NDRs over 40 pages.
- Polling, webhooks and the evaluator API create cases through the same deduplicating path.
- An address correction is written only after the TMS confirms that the pincode is serviceable.

**Verified writes and recovery.** All writes go through one executor: claim in a ledger, fresh read, policy checks, write, then verification on another read. The customer hears "done" only after verification. After an uncertain result the TMS is read before any retry. A cron job completes or settles writes left behind by a crash. It never sends one over a later customer message, a takeover or an opt-out, and expired, refused or exhausted writes go to a person.

**Contact preferences.** `STOP` and clearly directed requests ("stop messaging me", "leave me alone") are permanent opt-outs, stored before anything else happens and checked again immediately before every write. "Don't call me", "not until 5 pm", "not on WhatsApp" and "not so often" are kept as preferences, not opt-outs. See the [contact policy](docs/contact-policy.md).

**Safety.**
- The model proposes, code decides. The model sees only sanitized, tokenized text.
- Never a Sunday or a date outside today to today + 3 (IST); no refund or discount promises.
- Customer fields and messages are encrypted in D1; contact identity is an HMAC; logs carry no message text or personal data.

## Real, mocked or not connected

| Part | State |
|---|---|
| Language model | The default provider is a **deterministic mock** (`LLM_PROVIDER=mock`). A Workers AI provider exists and was evaluated in Stage 4, but it is not enabled |
| Public demo | Synthetic shipments and a **simulated TMS** inside the Worker |
| TMS | The real HTTP client is written for the sandbox TMS. Automated tests use a fake TMS. Earlier stages ran against the live sandbox; the current version has not |
| Webhooks | The receiving endpoint exists; **no webhook is registered** with the TMS |
| WhatsApp / SMS | **Not integrated.** Openers and reminders are stored in the web chat; nothing is delivered to a phone, and links are shared by an operator |
| Voice | **Interfaces only** (`src/voice`). There is no telephony, speech recognition or call, and nothing uses them yet |
| Cost metrics | The console can show cost, but nothing records it yet |

## Test evidence (2026-12-28, native Windows)

| Check | Result |
|---|---|
| `npm test` | 1,830 passed, 0 failed |
| Typecheck and production build (dry run) | Passed |
| Held-out paraphrases, mock model | 4 of 8 correct, engine and API alike; 0 forbidden actions |
| Pilot gold evaluation (300 conversations) | **Not run** on this version: the dataset was not available on this machine |
| Live site, real browser | Passed: home page, console login, filters, metrics, case view, takeover and release, chat to a verified (simulated) booking |
| Evaluator API, live | Refusals only (missing key, rejected key, unknown conversation). A full conversation with a valid TMS key is **not tested** live |
| Playwright suite, local Worker | 37 passed, 0 failed |
| Load test on a separate Cloudflare Worker and database, from one computer | Two runs, 3,298 requests: 1 refused (a booking, `DATABASE_BUSY`), no wrong 429. 50 guests worked through a full case at once; 600 requests were sent at once ([details](docs/stage-6-decisions.md#database-load-28-december-2026)) |
| Live sandbox tests | **Not run** on this version |

Results of earlier versions, including gold runs and the Workers AI evaluation, are in the stage documents. They do not cover the current opt-out rules. One held-out label was corrected under the approved opt-out policy: [evaluation plan, section 8](docs/evaluation-plan.md#8-label-corrections-audit-trail).

## Open work

- **G1 (evaluation and cost), incomplete:** the 300 gold conversations must be rerun on this version, and cost per rescued shipment is not computed (G1.3).
- **G2 (per-brand configuration), incomplete:** the configuration is validated data and falls back to a default, but the acceptance criteria are not signed off, and the `tone` setting has no effect yet.
- **Pincode:** address writes are gated on serviceability; the on-demand check in the console is missing.
- **Voice:** no provider is connected, and there is no simulation of a call.
- **Native-language review:** Hindi, Hinglish and Tamil wording and rules have not been checked by native speakers.
- **Rescued deliveries** cannot be counted until the TMS reports a delivered status.

## AI usage log

| Area | How AI was used | How it was reviewed |
|---|---|---|
| Implementation | Claude Code (Anthropic) wrote and changed code, tests and documents, including the opt-out and recovery fixes, the public demo and the console styling | Automated tests, typecheck and build |
| Policy | Claude Code raised conflicts between rules and labels | The owner decided the opt-out policy and approved the one label change |
| Release | Claude Code deployed, ran live browser checks and scanned the repository for secrets | Results, failures and gaps are listed under Test evidence |
| In the product | The deployed chat uses a deterministic mock, not a live AI model | Held-out phrases: 4 of 8 correct |

System design: [ARCHITECTURE.md](ARCHITECTURE.md).

## Setup

You need Node 22 or newer and npm. No Cloudflare account is needed for local work with the mock model.

```bash
npm install
npx playwright install chromium   # only for the e2e tests
npm run env:init                  # creates missing local keys in .dev.vars; prints names only
npm run env:check                 # validates .dev.vars by name
npm run dev                       # builds the SPA, migrates the local D1, starts wrangler dev
```

`npm run dev:api:nosecrets` starts the Worker with the fake keys in `config/smoke.env` instead. Run `npm run build:web` and `npm run db:migrate:local` first.

On Windows, start the tests from a path with an uppercase drive letter (`C:\...`). From `c:\...`, Vitest can fail to load the unit tests.

### Configuration

[`.env.example`](.env.example) lists the names with placeholders. Local values go in `.dev.vars` (gitignored); deployed secrets are set with `npx wrangler secret put <NAME>`. Never commit real values.

| Name | Purpose |
|---|---|
| `DATA_ENCRYPTION_KEY`, `CREDENTIAL_ENCRYPTION_KEY`, `IDENTITY_HMAC_KEY`, `CHAT_LINK_SECRET` | Required secrets, each base64 of 32 random bytes |
| `OPERATOR_SESSION_SECRET` | Same format; without it the console answers 503 |
| `WEBHOOK_SECRET` | Same format; only for TMS webhooks |
| `TMS_API_KEY`, `TMS_TENANT_ID` | TMS access for polling; set both or neither |
| `EVAL_API_ENABLED`, `EVAL_TENANT_ID` | Evaluator API, on in `wrangler.jsonc`; its tenant must differ from `TMS_TENANT_ID` |
| `DEMO_ENABLED` | `true` (set in `wrangler.jsonc`) opens the public demo chats and guest console. Any other value closes both and ends every guest session |
| `LLM_PROVIDER`, `LLM_MODEL` | `mock` (default) or `cloudflare-workers-ai` |
| `TMS_BASE_URL`, `TMS_RATE_LIMIT_PER_MINUTE` | TMS address and rate budget |

`GET /api/health` shows that the Worker runs. `GET /api/ready` lists the **names** of missing or invalid settings.

There are no default operator accounts. `npm run operator:provision` creates one in an existing tenant and prints its access key once. Operators sign in at `/console/operator-login`; `/console` offers visitors only the demo. Usage is at the top of [the script](scripts/provision-operator.mjs).

## Commands

| Command | What it does |
|---|---|
| `npm test` | Unit tests (Node) and Worker tests (workerd with local D1) |
| `npm run typecheck` / `npm run build` | Typecheck / typecheck, SPA build and Worker dry run |
| `npm run eval:gold` | Gold evaluation, synthetic fixtures and held-out phrases. The gold part is skipped without `data/raw/pilot_pack/` (customer data, never committed) |
| `npm run test:e2e` | Playwright against a local Worker |
| `npm run test:live` | Opt-in tests against the live sandbox; needs a sandbox key |

## Documentation

- Architecture: [module map and data model](docs/architecture-stage-1.md), [overview](docs/architecture.md)
- Policy: [contact policy](docs/contact-policy.md), [acceptance criteria](docs/acceptance-criteria.md)
- Evaluation: [evaluation plan](docs/evaluation-plan.md), [evidence matrix as of Stage 3](docs/competition-evaluation-matrix.md)
- TMS: [adapter](docs/tms-adapter.md), [NDR polling](docs/ndr-polling.md), [operations runbook](docs/tms-operations-runbook.md)
- Decisions by stage: [1](docs/stage-1-decisions.md), [2](docs/stage-2-decisions.md), [3](docs/stage-3-decisions.md), [4](docs/stage-4-decisions.md), [5](docs/stage-5-decisions.md), [6](docs/stage-6-decisions.md)
- [Roadmap](docs/implementation-roadmap.md)
