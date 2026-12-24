# TMS operations runbook (Stage 2)

**Status:** local only. Nothing has been deployed. Every Cloudflare command below is **prepared, not run**. Local runs in workerd/miniflare are not proof of Cloudflare production behaviour.

## 1. Environment files: what loads where

Verified by experiment with wrangler 4.177 (`docs/stage-2-decisions.md` P6):

| Command | Loads | Notes |
|---|---|---|
| `npm run dev:api` (`wrangler dev`) | `.dev.vars` **only** | `.env` is ignored while `.dev.vars` exists. Runs `scripts/check-env.mjs` first. |
| `npm run dev:api:nosecrets` (`wrangler dev --env-file config/smoke.env`) | `config/smoke.env` **only** | `.dev.vars` is **not** loaded. |
| `npm test` (workers project) | nothing from disk | Fake keys from `vitest.config.ts`; config in `test/workers/` so the root `.dev.vars` is never read. |
| `npm run test:e2e` | `config/smoke.env` | Via the Playwright webServer. |
| `npm run test:live` | `.dev.vars.stage2`, parsed in-process by `vitest.live.config.ts` | Values are never printed. |

`wrangler.jsonc` `vars` (non-secret, committed): `APP_ENV`, `EVAL_API_ENABLED`, `LLM_PROVIDER`, `LLM_MODEL`, `TMS_BASE_URL`, `TMS_RATE_LIMIT_PER_MINUTE=20`.

## 2. Required and optional values

| Name | Required for | Format |
|---|---|---|
| `DATA_ENCRYPTION_KEY` | always | base64, 32 bytes |
| `CREDENTIAL_ENCRYPTION_KEY` | always | base64, 32 bytes |
| `IDENTITY_HMAC_KEY` | always | base64, 32 bytes |
| `CHAT_LINK_SECRET` | always | base64, 32 bytes |
| `TMS_API_KEY` | polling, live tests | sandbox key |
| `WEBHOOK_SECRET` | webhook receiver (404 when unset) | base64, 32 bytes |
| `CREDENTIAL_KEY_VERSION` | rotation only (default 1) | integer ≥ 1 |
| `CREDENTIAL_ENCRYPTION_KEY_PREVIOUS` | rotation only | base64, 32 bytes |
| `ANTHROPIC_API_KEY` | Stage 4 | owner-supplied |

Check by **name** (values are never printed):
```bash
npm run env:check            # .dev.vars, dev profile
npm run env:check:live       # TMS key required as well
npm run env:init             # generate MISSING local keys once (never rotates a valid one)
node scripts/check-env.mjs --file config/smoke.env
```
`env:init` refuses to write to a git-tracked file. Local keys are generated once and kept, so local ciphertext stays readable across restarts.

## 3. Smoke tests

**No secrets** (no TMS traffic possible: there is no key):
```bash
npm run db:migrate:local
npm run dev:api:nosecrets      # then: GET /api/health -> 200, GET /api/ready -> 200
```
**Real local dev** (uses `.dev.vars`; polling talks to the sandbox):
```bash
npm run env:check:live && npm run dev
```
**Live sandbox integration suite** (writes **only** to synthetic NDRs it creates):
```bash
node scripts/live/create-sandbox-tenant.mjs   # once; refuses if .dev.vars.stage2 exists
npm run test:live                            # ~6-10 min at 20/min
```

## 4. Operating the poller

Inspect progress (local):
```bash
npx wrangler d1 execute DB --local --command "SELECT tenant_id, feed, status, current_page, consecutive_errors, last_error_code, last_completed_scan_at, next_run_after FROM polling_checkpoints"
```

| Symptom | Meaning | Action |
|---|---|---|
| `status=error`, `last_error_code=INTERNAL`, rising `consecutive_errors` | TMS 5xx on a page | None; backoff resumes the same page. After 5 or more errors, check TMS health (`GET /health`). |
| `last_error_code=RATE_LIMITED` | 429 from the TMS | None; resumes after Retry-After. If frequent, check for another consumer of the key (the budget assumes we are the only one). |
| `NON_ADVANCING_PAGE` | TMS returned `next_page ≤ page` | TMS bug; the scan stops (fail closed). Report it, then reset the checkpoint (below). |
| `lease_until` in the future, no progress | runner died holding the lease | Wait for it to expire (5 min); the next run resumes. |
| `invalid_records > 0` | unknown reason code or missing field | Check the TMS for a new reason code; it needs a schema migration to admit. |

Reset a feed to rescan from page 1 (safe: dedupe):
```bash
npx wrangler d1 execute DB --local --command "UPDATE polling_checkpoints SET status='idle', current_page=1, next_run_after=NULL, lease_owner=NULL, lease_until=NULL WHERE feed='ndr_open'"
```

## 5. Stuck actions

- `shipment_actions` rows in `pending`, `in_flight` or `unknown` with an expired `lease_until` are recovered by cron (`findStale` → `recover`): read first, then verify, retry with the same key, or hand to human review.
- `needs_human_review` rows carry `review_reason` and `verification_json` (field names only).
- **Never** resend a write manually with a new key.

## 6. Remote setup (prepared, NOT run; needs the owner's free account and approval)

```bash
npx wrangler login
npx wrangler d1 create dellivery-rescue           # then put database_id in wrangler.jsonc
npx wrangler d1 migrations apply DB --remote
# Secrets (values typed at the prompt, never on the command line):
for s in DATA_ENCRYPTION_KEY CREDENTIAL_ENCRYPTION_KEY IDENTITY_HMAC_KEY CHAT_LINK_SECRET WEBHOOK_SECRET TMS_API_KEY; do npx wrangler secret put $s; done
npm run build            # includes wrangler deploy --dry-run
# npx wrangler deploy    # only after owner approval
```

Notes:
- Generate production keys freshly (`node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` in a private terminal). Never reuse local or test keys.
- Free plan: cron triggers, D1 and SQLite Durable Objects are available. Watch the daily request and CPU limits. No paid plan or payment method.
- Webhook registration (after deploy and approval only):
  1. compute the URL `https://<worker-host>/api/webhooks/tms/<tenantId>/<HMAC token>`;
  2. add the host to `allowedWebhookHosts`;
  3. register on tenant `t0f85c1bb`.

**Not yet tested remotely:** DO placement and latency, D1 remote latency and batch limits, cron timing, `waitUntil` budget, Free-plan CPU limits. Remote behaviour must be verified after the first deploy before any readiness claim.
