# Implementation roadmap

Five calendar days. Each stage ends at a **testing gate**: the listed acceptance criteria (`acceptance-criteria.md`) must have automated evidence before the next dependent stage starts. Stages are in the owner's order. A "Day" is a target, not a commitment.

| Stage | Objective | Depends on | Day | Testing gate (must pass) |
|---|---|---|---|---|
| 0 | Source audit (this) | — | 0 | Owner review of the six docs; blocker list acknowledged |
| 1 | Architecture, data model, eval-first setup | 0; **M-1 raw pack** for the harness fixtures | 1 | Repo scaffold builds; policy engine unit tests (dates/IST/Sunday/slots/PIN/STOP) green; fake-TMS contract tests skeleton; eval harness runs against a stub and produces an aggregate report; synthetic fixtures committed, raw data gitignored |
| 2 | Foundation + TMS adapter | 1; **M-2 sandbox URL + key**; live captures for Q-T1–T12 | 1–2 | M2.1–M2.10 against the fake TMS; 🔍 pagination over 2,000 sandbox NDRs; sanitized response captures committed as fixtures; verifiers defined per write type |
| 3 | Case management + durable workflows | 2 | 2 | Ingestion dedupe (poll+webhook race); checkpoint resume; action ledger state machine incl. lost-response reconciliation; ConversationActor serialization; reminder alarm fires once; STOP suppression races; M4.1–M4.4, M6.4–M6.6 |
| 4 | Conversation intelligence | 3; Q-P1 decided; LLM key | 2–3 | Eval API EV.1–EV.5; gold replay ≥ gates in `evaluation-plan.md` §5 on sample, then full 300; safety gates at zero; PII capture test |
| 5 | Customer chat UI | 4 (API) | 3 | Signed-link tests (tamper/expiry); E2E chat per reason in 4 languages; structured address form path |
| 6 | Ops console | 3 (data), 4 (actor takeover) | 3–4 | M5.1–M5.6; takeover race test; metrics computed from fixtures match hand-computed values |
| 7 | Good-to-have & bonus | 4–6 | 4 | G2.1–G2.3; G1.3 cost; BX.1–BX.2; BX.3 only if credentials exist (else labelled simulation) |
| 8 | Production hardening | all | 5 | Deployed URL; full 300 gold + synthetic suite against the deployment; secret scan; log PII scan; load test of the limiter; walkthrough script; M1 page count |

## Parallelizable workstreams

These can run in **separate git worktrees or subagents** once Stage 1 has frozen the shared interfaces (domain types, ledger schema, the adapter interface, the actor message protocol):

- **A: TMS adapter + KeyGate + fake TMS** (Stage 2). Isolated behind an interface. Worktree justified.
- **B: Policy engine + output guard + multilingual templates.** A pure library with no I/O. Can start in Stage 1 alongside A.
- **C: Eval harness + synthetic fixtures.** Depends only on the eval API contract and the raw pack.
- **D: Chat SPA and console SPA** (Stages 5/6). They can be built against a mocked API from Stage 3 onward. Two parallel UI streams.
- **E: Voice research spike** (bonus). Fully separate, and only if credentials appear.

These must **not** be parallelized: the action ledger/ConversationActor core (Stage 3) and the orchestrator (Stage 4). Concurrency correctness there needs one owner.

## Critical path
Stage 1 → Stage 2 (sandbox captures) → Stage 3 (ledger + actor) → Stage 4 (agent + eval API) → Stage 8 deploy + full eval.

The two external inputs on this path are **M-1** (the raw pilot pack) and **M-2** (the sandbox URL, key and docs). Without them, Stage 1 can deliver everything except gold fixtures, and Stage 2 can deliver everything except live verification.

## Risk buffer
- Deploy a skeleton to the chosen host at the end of Stage 2, so the hosting limits (CPU time, Durable Objects, cron) are measured on Day 2, not Day 5.
- Run the gold replay nightly from Stage 4 onward. The rate budget makes a full 300-conversation replay take roughly 50 minutes per key (≈4 TMS calls per conversation at 24/min).

## Stage 1 update (2026-12-23, after owner decisions D-1–D-4)

The owner's decisions in `stage-1-decisions.md` change the plan as follows:

- **Hosting is locked** to Cloudflare Workers Free + D1 + SQLite Durable Objects + Cron (D-3). The Stage 2 risk-buffer item "deploy a skeleton" now means a Free-plan deploy, which needs approval at that point. Paid Workers is used only after measured CPU proves Free inadequate.
- **Privacy pipeline is locked** (D-1): deterministic extraction → sanitized model input → deterministic policy → local templates. It already exists as a library with tests. Stage 4 adds the Anthropic provider behind `LlmProvider` **without** changing the boundary.
- **Opt-out scope is locked** (D-2): contact-scoped HMAC in production, shipment scope only for evaluator tenants with `EVAL_API_ENABLED=true`.
- **Built ahead of plan in Stage 1:**
  - the policy engine, action executor (uncertain-write protocol) and FakeTms;
  - a deterministic conversation engine with 4-language templates;
  - the D1 schema with constraint triggers;
  - both DOs with workers tests;
  - the gold harness at 3 pinned clocks;
  - synthetic and held-out fixtures.
- **Stage 2 (TMS adapter).**
  - Implement `TmsPort` over HTTP through `TmsKeyGate`; it is the only module that calls the TMS.
  - Read retries and error classification.
  - The D1 `ActionLedger` implementation mirroring `InMemoryActionLedger`.
  - NDR polling into `ndr_cases`.
  - Use a **clean sandbox tenant** for webhook work: the Stage 0.5 tenant has placeholder webhook registrations.
- **Stage 3.**
  - Wire `/api/eval/*` (currently 501) to the engine.
  - Persist encrypted conversation state and messages.
  - Hook the ConversationActor alarm to `decideReminderTimer`.
  - Run the gold replay end to end against the fake TMS, then the sandbox.
- **Stage 4.**
  - `AnthropicProvider` (`claude-haiku-5-5`); the owner supplies `ANTHROPIC_API_KEY`.
  - Gate: gold ≥ the mock baseline **and** held-out paraphrases materially above the mock's 3/8.
  - Privacy, forbidden-action and Sunday gates stay at zero.

## Stage 2 update (2026-12-24, TMS integration, ledger, ingestion)

Earlier sections are kept as the record. What Stage 2 changed:

- **Built.**
  - HTTP `TmsClient` (all documented routes) behind `TmsKeyGate` at 20/min/key, with priority shares and an exact sliding window.
  - D1 `ActionLedger` with atomic claims and stale-claim takeover.
  - Encrypted credential store with key versions.
  - Durable open/closed NDR poller with checkpoints.
  - Token-gated webhook receiver (not registered).
  - Cron: recovery + polling every 5 min.
  - Env checker and smoke profile.
  - See `docs/tms-adapter.md`, `docs/ndr-polling.md`, `docs/tms-operations-runbook.md`, `docs/stage-2-decisions.md` and `docs/stage-2-verification.md`.
- **Rules corrected** (Stage 1 review): opt-out no longer blocks sync, reconciliation or operators; RTO no longer blocks recording an opt-out; reattempt bookings are consumed by a newer attempt; shipment status is not frozen; unknown serviceability hands off.
- **New sandbox tenant** `t0f85c1bb` for live tests and future webhook registration. Its key is in the gitignored `.dev.vars.stage2`. The Stage 0.5 tenant `t11ca2600` keeps its placeholder webhook registrations and should not be used for webhook work.
- **Stage 3 inputs:**
  - wire `/api/eval/*` to the engine with `tmsClientForKey` (interactive) and `D1ActionLedger`;
  - evaluator tenants via `TmsCredentialStore.put/findTenantByKey`;
  - conversation persistence.
- **Still open:**
  - Q-T8: no DELIVERED status has been observed;
  - remote Cloudflare behaviour is untested;
  - webhook registration needs a deployed HTTPS endpoint and owner approval.

## Stage 3 update (2026-12-24, case management, durable conversations, evaluator API)

Earlier sections are kept as the record. What Stage 3 changed:

- **Built.**
  - Evaluator API (`/api/eval/conversations`, `/messages`) on the real conversation service, flag-gated, with exact response schemas.
  - Central case eligibility before the first message and again at reminder time (R1).
  - Quarantine of unknown, empty and malformed reason codes (R2) and of NDRs without a usable phone (R3).
  - Explicit tenant identity: `TMS_TENANT_ID` and `EVAL_TENANT_ID` (R4).
  - D1 conversation repository with encrypted state, customer and message bodies (migration `0003`).
  - Fenced D1 turn lease (migration `0004`): one transactional commit per turn, so a stale turn writes nothing. Durable reminder and escalation through fenced D1 claims, with a cron alarm-recovery sweep. The `ConversationActor` keeps the takeover epoch and timer.
  - Gold through the actual API (`eval-api` project).
  - Opt-in live suite `test:live:stage3`.
  - See `docs/stage-3-decisions.md` and `docs/competition-evaluation-matrix.md`.
- **Evidence.**
  - Gold through the API, 300 × Wed/Fri/Sat: action, fields, language, script and readback 1.0; forbidden 0; privacy 0 (provider and logs); contract, persistence and ledger failures 0; `no_reply` 100%.
  - Held-out paraphrases 3/8 (mock).
  - Live sandbox subset passed: start, readback, verified reattempt, no duplicate write, credential persistence, resume, closed-case suppression, STOP, 404 and an honest 429 → 503.
- **Not done** (by design): real model, customer UI, Ops console, WhatsApp/voice, remote deploy, webhook registration.
- **Stage 4 inputs:**
  - swap `MockProvider` for `AnthropicProvider` behind the same `LlmGateway` (`ServiceDeps.provider` / `LLM_PROVIDER`);
  - the gate stays: gold through the API ≥ the mock baseline, held-out materially above 3/8, safety gates at zero.
