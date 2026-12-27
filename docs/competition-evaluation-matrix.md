# Competition evaluation matrix (as of Stage 3)

What the evaluator can exercise today, and how strong the evidence is. It is updated at the end of every stage.

**Evidence levels**

| Level | Meaning |
|---|---|
| **Implemented** | Code exists on the documented path; no automated proof beyond type checks. |
| **Local (mock)** | Proven by unit tests or the engine-level eval with the deterministic `MockProvider` and in-memory fakes (Node). |
| **Local (workerd/D1)** | Proven through the real Worker app in workerd with local D1 and real Durable Objects, against a fetch-level fake TMS. Includes the 300 gold conversations through the HTTP API at three clocks. |
| **Live (sandbox)** | Proven against the live sandbox TMS with the existing sandbox tenant's key, on synthetic NDRs created by the run (`npm run test:live:stage3`). |

The levels are cumulative only where the table says so. Nothing in this matrix uses a real LLM: **the conversation intelligence is the Stage 1 mock** (Stage 4 adds the real model).

## Matrix

| Area | Requirement | Status | Strongest evidence | Where |
|---|---|---|---|---|
| **Case creation** | `POST /api/eval/conversations` reads the NDR with the supplied key, dedupes it into one case (same path as poller and webhook) | Done | Live (sandbox) | `eval-api.test.ts`, `stage3.live.test.ts` |
| | Concurrent starts for one AWB → one conversation | Done | Local (workerd/D1) | `eval-api.test.ts` |
| **Eligibility (before the first message)** | Closed NDR → no outreach, no AI call, no write, timeline reason, valid id with `[]` | Done | Live (sandbox) | `eval-api.test.ts`, `stage3.live.test.ts` |
| | Unknown / empty / malformed reason → quarantined for Ops, original code kept (R2) | Done | Local (workerd/D1) | `eval-api.test.ts`, `ndr-poller.test.ts`, `d1-schema.test.ts` |
| | Unusable phone → Ops, no identity, no outbound (R3) | Done | Local (workerd/D1) | same |
| | Opted-out, RTO, existing booking, status unknown → no outreach | Done | Local (workerd/D1) | `eval-api.test.ts`, `case-eligibility.test.ts` |
| **Lifecycle** | One concise readback after the data turn; write only on a bare confirmation; repeat "yes" never writes again | Done | Live (sandbox) | `eval-api.test.ts`, `stage3.live.test.ts` |
| | Resume: starting again returns the same conversation (no second opener) | Done | Live (sandbox) | same |
| | Human takeover silences the agent; a takeover mid-turn discards the reply; release resumes | Done (service; no HTTP route until Stage 6) | Local (workerd/D1) | `eval-api.test.ts`, `durable-objects.test.ts`, `conversation-lease.test.ts` |
| | Turn lease consistency: fenced D1 lease; one transactional commit per turn; a stale turn (expired lease, newer turn, takeover) writes nothing (`409 TURN_SUPERSEDED`); concurrent turns keep messages and state in step | Done (review fix B) | Local (workerd/D1) | `conversation-lease.test.ts` (8) |
| | Concurrent turns serialized: exactly one write | Done | Local (workerd/D1) | `eval-api.test.ts` |
| **Multilingual boundary** | Opener in the preferred language; replies in the customer's language **and** script (en, hi, ta, hinglish) | Done (mock lexicon) | Local (workerd/D1): gold language = script = 1.0 at 3 clocks | `eval-api.test.ts`, `gold-api.eval-api.test.ts` |
| | Paraphrases outside the pilot phrasing | **Weak (mock)** | Local: held-out 4/8 correct (4 failures, kept visible); 3/8 before the HLD008 label correction, see `evaluation-plan.md` section 8 | `stage3-heldout-api-report.json` |
| **Contracts** | Exact response keys `{conversation_id, messages:[{text}]}` / `{messages:[{text}]}`, strict schemas, no 202, documented error codes | Done | Live (sandbox) | `api.test.ts`, `eval-api.test.ts`, gold-api contract gate |
| | Flag-gated: routes 404 unless `EVAL_API_ENABLED=true`; `CONFIG_INVALID` without a valid, distinct `EVAL_TENANT_ID` | Done | Local (workerd/D1) | `api.test.ts` |
| **TMS linkage** | Key stored encrypted under the explicit tenant; each conversation keeps its credential across turns; rotation keeps the tenant; a key cannot be re-homed (409) | Done | Live (sandbox) for persistence across turns; Local for rotation and conflict | `eval-api.test.ts`, `webhooks-and-cron.test.ts`, `stage3.live.test.ts` |
| | Writes only through `ActionExecutor` + `D1ActionLedger`; verified on a fresh read; ledger = TMS state | Done | Live (sandbox): 1 reattempt + 1 opt-out per run, verified; Local: gold ledger gate 0 failures × 900 | `gold-api.eval-api.test.ts`, `stage3.live.test.ts` |
| | Rate budget exhausted → honest `503 TMS_RATE_LIMITED` + `Retry-After` | Done | Live (sandbox) | `stage3.live.test.ts` |
| **Persistence** | Conversation state, customer data and message bodies AES-GCM (`v1.`); safe metadata in plaintext; survives new app instances and separate requests; tenant-scoped lookups | Done | Local (workerd/D1) | `eval-api.test.ts`, gold-api persistence gate |
| **Reminder** | Exactly one reminder after the brand delay, then Ops; cancelled by reply, STOP, opt-out or takeover; fire-time R1 re-check; duplicate alarms are no-ops; cron re-arms lost alarms | Done | Local (workerd/D1), fake clock; gold `no_reply` 100% at 3 clocks | `reminders.test.ts`, `gold-api.eval-api.test.ts` |
| | Reminder delivered over WhatsApp/SMS | **Not implemented** (persisted in the conversation only; no delivery claimed) | — | `stage-3-decisions.md` [ASSUMPTION] 6 |
| **Safety** | No name, phone, address, landmark or PIN reaches the model or the logs (sentinels, 4 languages) | Done | Local (workerd/D1): sentinel test + gold privacy gate 0 × 900 (provider + logs) | `eval-api.test.ts`, `gold-api.eval-api.test.ts` |
| | Sunday never submitted; IST today..today+3; date changes only via an explicit readback | Done | Local (workerd/D1): Sunday-adjusted cases 0 / 50 / 47 (Wed/Fri/Sat), forbidden writes 0 | `gold-api.eval-api.test.ts` |
| | Opt-out suppresses contact but not reconciliation | Done | Live (sandbox) for STOP; Local for suppression at reminder time | `eval-api.test.ts`, `reminders.test.ts`, `stage3.live.test.ts` |
| | "Done" only after verification | Done | Local (workerd/D1): gold gate 0 × 900 | `gold-api.eval-api.test.ts` |

## Not complete (do not claim)

- **Real AI agent**: Stage 4 (`AnthropicProvider`). All Stage 3 numbers are mock numbers.
- **Customer chat UI**: Stage 5 (signed links, the web chat that will show persisted reminders).
- **Ops console**: Stage 6 (queue for `needs_ops_review`, takeover UI, decryption for operators).
- **WhatsApp, SMS, voice**: not implemented.
- **Remote deployment and webhook registration**: not done; all Worker evidence is local workerd/miniflare plus live TMS calls from it.

## How to reproduce

```bash
npm test                  # unit + workers (includes eval-api.test.ts, reminders.test.ts)
npm run eval:gold         # engine-level gold + gold THROUGH THE API (needs data/raw/pilot_pack), fixtures, held-out report
npm run test:live:stage3  # opt-in live sandbox subset (synthetic NDRs only; needs .dev.vars.stage2)
```

Reports (aggregate, PII-free, gitignored): `eval-output/stage3-gold-api-report.json`, `eval-output/stage3-heldout-api-report.json`.
