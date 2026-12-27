# Execution ledger, Stages 4–8

The stage definitions and gates come from `docs/implementation-roadmap.md` (Stages 0–8; 8 is the last). Requirement IDs come from `docs/acceptance-criteria.md`. This ledger records status and evidence only. It changes no requirement.

Status: **verified** = gate evidence was executed; **in progress**; **blocked**; **not started**.

## Dependency graph (from the roadmap)

```
Stage 3 (committed) ──► Stage 4 (conversation intelligence) ──► Stage 5 (chat UI) ──┐
        │                         │                                                     ├─► Stage 7 (good-to-have, bonus) ─► Stage 8 (hardening, deploy)
        └────────── data ─────────┴── actor takeover ──► Stage 6 (ops console) ─────────┘
```

- The roadmap allows the chat SPA and the console SPA to be built in parallel against the Stage 3 API (workstream D). The Stage 4 orchestrator must not be parallelized.
- Stage 8 needs a deployed URL, which needs owner approval: Free plan, `database_id`, secrets, remote migrations.

## Status

| Stage | Owner | Depends on | Gate (roadmap) | Status | Evidence / blocker |
|---|---|---|---|---|---|
| 4 | lead, main checkout | 3 | EV.1–EV.5; gold ≥ §5 gates on sample then full 300; safety at zero; PII capture; gold ≥ mock; held-out materially above 3/8 | **PASS, accepted by the owner (run 5, 2026-12-27); committed on local `main`; Granite disabled by default** | Granite 4.0 H Micro: 40-call screening at the 10 s limit, 40/40 ok, p95 4.4 s (max 8.4 s); held-out 7/8 with safety zero. Gold sample replay 1 (wed) failed macro-F1 0.8438 < 0.85, recall(no_promise) 0 < 0.95 and field accuracy 0.8636 < 0.95; safety zero, 33/33 calls ok, p95 4.4 s, 62.65 neurons. Evidence: `eval-output/stage4-llm-report-granite-4-0-h-micro-full.json`, `eval-output/stage4-granite-4-0-h-micro-full.log`. Run 2 with the D4-7 prompt correction fixed macro-F1 and recall(no_promise) (both 1.0) but failed field accuracy (0.7727) and the smoke check; the `dayRef` part was reverted. Evidence: `eval-output/stage4-llm-report-granite-4-0-h-micro-full-run2-failed.json`, `eval-output/stage4-granite-4-0-h-micro-full-run2.log`. Run 3, with D4-4 revised (code decides explicit day and slot), passed held-out 7/8 and the sample at wed, fri and sat, then failed the full 300 at wed on recall(no_promise) 0.8824 < 0.95 (15 of 17). Evidence: the `-full-run3` report and log in `eval-output/`. Run 4, with deterministic intent checks (D4-9), passed held-out 7/8, the sample at all three clocks and the full wed (300 of 300), then failed the full fri on one `/messages` request without a valid response (contract 1, persistence 1); sat did not run. Evidence: the `-full-run4` report and log. Run 5, the one approved rerun with the laptop kept awake, passed every gate: held-out 7/8, the sample and the full 300 at wed, fri and sat (900 of 900), 875 calls, 0 failures, p95 4.9 s, 2 calls over 10 s. Evidence: the `-full-run5` report and log. GLM-4.7-Flash failed; Llama 3.1 8B is deprecated. The mock path passes: `npm test`, `eval:gold` 17/17. See `docs/stage-4-decisions.md`. |
| 5 | worker (Sonnet), branch `stage5-chat-ui` `f2832bf`; fixes `stage56-fixes` `66632da` | 4 (API) | Signed-link tests (tamper/expiry); E2E chat per reason in 4 languages; structured address form path | **verified on `integration-5-6`** (not on main) | Link unit and API tests; Playwright 25/25 (5 reasons x 4 languages + the address form, mock provider and fake TMS); structured address in one turn with no model call. Open: no console UI button to issue a link (API only); chat started through the eval API in E2E. |
| 6 | worker (Sonnet), branch `stage6-ops-console` `93e3233`; fixes `66632da` | 3, 4 (takeover) | M5.1-M5.6; takeover race test; fixture metrics = hand-computed | **verified on `integration-5-6`**, except M4.5 live | Console workers tests; takeover race test; metrics match hand-computed fixture values. Rescued stays `null` until a delivered status is ingested (Q-T8 open). Migration `0005`. Operator provisioning script. Open: no browser E2E of the console UI. |
| 7 | — | 4–6 | G2.1–G2.3; G1.3 cost; BX.1–BX.2; BX.3 only with credentials (else a labelled simulation) | not started (held) | Depends on Stages 4–6. Stage 4 is accepted and committed, but Stages 5–6 are unmerged on `integration-5-6`. G1.3 cost depends on the provider decision. Held for an owner decision. |
| 8 | — | all | Deployed URL; full 300 gold + synthetic suite against the deployment; secret scan; log PII scan; limiter load test; walkthrough script; M1 page count | not started | The deploy, GitHub push and webhook registration each need explicit owner approval. |

## Integration state (2026-12-27)

- Branch `integration-5-6` @ `4c0b667` = `47f1a47` + Stage 6 + Stage 5 + review fixes + the lease-test fix. It does **not** contain the Stage 4 commit on `main`. Nothing is merged into `main`, and nothing is pushed.
- Gates on that branch: typecheck clean; `npm test` 548 passed, with 1 failure: the known `conversation-lease` rate-limit flake, fixed in `4c0b667`, then 5/5 runs green; `eval:gold` 17/17 with the pilot pack; e2e 25/25; build passes; `check-env` (smoke) passes; `git diff --check` clean; 0 secret or PII hits in the added lines.
- Independent review (read-only): 0 critical, 1 high, 7 medium or low findings, all fixed in `66632da`.

## Gaps in the sources

- The scored rubric (points per area), the 20-minute walkthrough format and its expected questions are **not in the repository**. The traceability matrix can map the M, G and BX IDs only; points are "not stated" until the owner supplies the brief and checklist.

## Integration rules

- Worktrees are created with WSL git from `47f1a47`. `worktree.baseRef: "head"` is set in `.claude/settings.local.json`, which is excluded locally. They do not contain the Stage 4 work.
- Shared files touched by workers are kept to the minimum lines: `src/worker/index.ts` (route mounts, Stages 5 and 6), `src/worker/env.ts` and `src/worker/conversations/service.ts` (Stage 6 only, outside the Stage 4 hunks), and `src/web/App.tsx` (Stage 5 only). Only Stage 6 may add a migration.
- The lead reviews each branch diff, merges it into the integration state and runs the full suite: `npm test`, typecheck, `eval:gold`, e2e, build and scans.
