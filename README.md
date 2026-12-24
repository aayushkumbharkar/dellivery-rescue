# Dellivery Rescue

AI-assisted resolution of failed deliveries (NDRs) for Dellivery:
- TMS integration;
- a multilingual (en / hi / hinglish / ta) recovery conversation;
- verified write-back to the TMS;
- an Ops console.

**Status: Stage 1 (foundation) complete, awaiting review.** The following do not exist yet:
- the live TMS adapter;
- a real LLM provider;
- the customer chat and the Ops console.

The evaluator API routes are defined and validated, but they return `501 NOT_IMPLEMENTED`.

## Requirements

- Node ≥ 22 (developed on Node 26) and npm.
- No Cloudflare account is needed for local work. Nothing is deployed.

## Setup

```bash
npm install                     # install scripts are allowed only for esbuild + workerd (package.json "allowScripts")
npx playwright install chromium # only for the e2e test
```

**Local secrets.** Copy `.env.example` to `.dev.vars` and fill in real values. `.dev.vars` is gitignored and must never be committed or printed. Key values are base64 of 32 random bytes, for example:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

## Run

| Command | What it does |
|---|---|
| `npm run dev` | Build the SPA, apply D1 migrations locally, then `wrangler dev` (reads `.dev.vars`) |
| `npm run dev:api:nosecrets` | `wrangler dev --env-file .env.example`: placeholder config only, never touches `.dev.vars` |
| `npm run dev:web` | Vite dev server on :5173, proxying `/api` to :8787 |
| `npm run db:migrate:local` | Apply `migrations/` to the local D1 database |
| `npm run build` | Typecheck (4 tsconfigs) + SPA build + Worker dry-run bundle (`dist/`) |

Endpoints: `GET /api/health`, `GET /api/ready`. `ready` returns 503 and lists the **names** of missing or invalid secrets. The evaluator routes `POST /api/eval/conversations` and `POST /api/eval/conversations/{id}/messages` exist only when `EVAL_API_ENABLED=true`.

## Test

| Command | Suite |
|---|---|
| `npm test` | unit (Node) + workers (workerd + local D1) |
| `npm run test:unit` / `npm run test:workers` | One suite |
| `npm run eval:gold` | Gold eval (300 pilot conversations × 3 pinned clocks, **local data only**), synthetic fixtures, held-out paraphrases, timing. Reports go to `eval-output/` (gitignored, aggregate, no PII) |
| `npm run test:e2e` | Playwright against `wrangler dev` with `.env.example` |

The gold eval needs the pilot pack in `data/raw/pilot_pack/` (gitignored). Without it, that suite is skipped and the synthetic fixtures still run.

## Layout

```
src/shared/contracts   zod contracts: TMS wire (observed fields only), domain, eval API, brand config
src/domain             pure logic: time (IST), policy, privacy, ledger + executor, conversation engine, scheduler, rate limit, logging
src/ai                 LlmProvider interface, privacy-enforcing gateway, deterministic mock
src/tms                TmsPort interface (HTTP adapter arrives in Stage 2)
src/voice              telephony / ASR / TTS interfaces (bonus; simulation-labelled)
src/worker             Hono app, routes, Durable Objects (TmsKeyGate, ConversationActor)
src/web                React status page
migrations             D1 schema
eval                   gold loader / interpretation / runner / scoring
test                   unit, workers, eval, e2e, support (FakeTms, sentinel PII)
data/fixtures          synthetic, committable fixtures
docs                   source docs (originals untouched) + stage reports and decisions
```

Start with `docs/stage-1-decisions.md` and `docs/architecture-stage-1.md`.
