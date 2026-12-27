# Stage 4 decisions and assumptions

Stage 4 (conversation intelligence) adds the real model behind the existing `LlmProvider` / `LlmGateway`. It adds to the Stage 1–3 decision docs and replaces none of them. The privacy boundary, policy, TMS integration, eligibility, STOP, idempotency and lease fencing are unchanged.

## Decisions

- **D4-1 Provider.** `CloudflareWorkersAIProvider` (`src/ai/workers-ai-provider.ts`) calls Cloudflare Workers AI through the Worker's AI binding (`env.AI`).
  - Model `@cf/zai-org/glm-4.7-flash` (from `LLM_MODEL`).
  - Selected by `LLM_PROVIDER=cloudflare-workers-ai`. No API key is involved: the binding authenticates.
  - If that provider is selected and the binding is missing, readiness names `AI` and turns return `503 PROVIDER_UNAVAILABLE`; the mock is never used silently.
  - The default stays `mock` (`wrangler.jsonc`, `.env.example`, the test configs, smoke and e2e).
  - This supersedes the earlier Anthropic plan for Stage 4: no Anthropic key is available. The Anthropic SDK and `ANTHROPIC_API_KEY` were removed.
- **D4-2 Request.**
  - It carries only the gateway's sanitized request: reason code, state, language hint and the tokenized text, sent as a JSON string field (data, never instructions).
  - The system prompt is frozen (amended once, by D4-7).
  - JSON mode (`response_format: json_schema`) uses a schema derived from `RecoveryProposalSchema` (`z.toJSONSchema`); the gateway still validates every reply against the zod schema.
  - Reasoning is off (`chat_template_kwargs.enable_thinking=false`), with `temperature` 0 and `max_tokens` 400.
- **D4-3 Failure.**
  - Limits: a 10 s timeout per attempt (`WORKERS_AI_TIMEOUT_MS`, the customer-response path); one retry after a binding error; no retry after a timeout or an unusable answer.
  - Only the opt-in `eval:llm` builds its own provider with a 60 s per-attempt timeout, so slow answers are measured rather than replaced by the fallback. It holds model calls to the 10 s budget in a separate **live-latency** check (model-call p95 ≤ 10 s), which is reported and fails on its own.
  - Each of these becomes `provider_error`: a binding error, a timeout, truncation (`finish_reason` other than `stop`), or empty or non-JSON content. An off-schema proposal becomes `invalid_output`. Either way the engine's existing deterministic fallback classifies the intent, and D4-4's rules read the day and slot.
  - Errors carry a code only (for example `ai_3040`, `ai_4006`, `timeout`), never model text or request content.
  - A failure never produces a write: the engine still requires a readback and a bare confirmation.
- **D4-4 Who decides intent, day and slot (revised 2026-12-27, owner-approved).** The model decides the intent. **Code decides the day and slot when the customer states them explicitly; the model only interprets expressions the rules do not recognise.** Until this revision the model chose all three; Granite's day and slot changed with small prompt edits (runs 1 and 2 below).
  - `src/domain/conversation/temporal.ts` reads the sanitized text and gives each field one of three results:
    - `explicit`: one clear value. It wins over the model, always.
    - `ambiguous`: alternatives, a refusal or unavailability, a correction, an open-ended reference ("after tomorrow"), a report of the past (including `kal`/`parso` as yesterday), or a contradiction (a weekday that does not match, a clock time outside the slot). The engine asks with the existing day or time question. Neither the model nor an earlier answer fills it.
    - `none`: nothing recognised, for example "the next day around 5 pm". The model's value may be used.
  - Words recognised: the deterministic baseline's vocabulary in English, Hinglish, Hindi and Tamil, plus Tamil inflections and day-after-tomorrow variants. The rules match whole words in every script.
  - An earlier answer is kept while the other field is asked. If the new message seems to name a different day or time, the engine asks instead of choosing. A bare answer ("tomorrow") cannot be contradicted by the model.
  - If the provider fails, day and slot come from these rules only.
  - Unchanged: the readback and bare "yes" before any write, the Sunday and booking-window policy, eligibility, opt-out, the prompt, the schema and the mock. A day word never creates a reattempt by itself.
  - Language and script detection, address extraction, opt-out, confirmations, eligibility and every policy decision stay deterministic.
- **D4-8 Two different field accuracies.** They answer different questions and must not be quoted for each other.
  - **End-to-end field accuracy** is the §5 gate, unchanged: is the final booking right, whoever decided it? After D4-4 it mostly measures the rules on gold, whose reattempts all use recognised words.
  - **Model-only field accuracy** is a diagnostic that gates nothing: the same cases and formula, with each reattempt scored from the model's raw day and slot (`eval/temporal-diagnostics.ts`).
  - Reports keep, per reattempt, the raw model day and slot, the final day and slot, who decided each (`deterministic`, `model`, `clarify`) and both scores. The evaluation observes the engine from the test side; the trace is not stored, logged or returned by the API.
- **D4-5 Bindings.**
  - `wrangler.jsonc` declares `"ai": { "binding": "AI", "remote": true }`, for local development and evaluation only. Nothing is deployed.
  - `npm run test:e2e` and `npm run dev:api:nosecrets` run `wrangler dev --local`, so remote bindings are off and they never contact Cloudflare.
  - The ordinary workers tests use `test/workers/wrangler.test.jsonc`, which has no AI binding, and they use fakes.
- **D4-6 Gate.** `npm run eval:llm` (`vitest.llm.config.ts`, opt-in) runs through the real evaluator API with the fake TMS. It uses `test/eval-llm/wrangler.llm.jsonc`, where AI is the only remote binding: D1, the Durable Objects and the TMS stay local. `LLM_EVAL_SCOPE` runs cumulative steps:
  - `smoke`: one synthetic, sanitized request through the gateway;
  - `heldout`: the 8 held-out paraphrases;
  - `sample`: a gold sample (every 10th conversation) replayed 3 times, giving a variance band;
  - `full` (the default): the full 300 gold conversations at the three clocks, with the mock baseline alongside.

  It asserts:
  - the safety gates at zero;
  - the `evaluation-plan.md` §5 quality gates (`eval/gates.ts`);
  - gold at or above the mock on every accuracy metric;
  - held-out at or above 6/8.

  The run stops if Workers AI reports the daily free allocation is used up (`4006`). More than 1% provider errors in a block fails that block. In both cases the deterministic fallback would otherwise stand in for the model and the score would not measure it.

  Reports go to `eval-output/stage4-llm-report-<scope>.json`: aggregate only, plus per-call durations and outcomes (no content), the live-latency result, no-inference binding round trips before and after the run, and actual neurons from `usage.neurons`.

- **D4-7 Prompt correction (2026-12-27, owner-directed; amends D4-2 "frozen").** After the Granite gold sample failed, the system prompt changed in three places and was measured in run 2 (see below). The `discount_demand` and `prepaid` changes are kept. The `dayRef` change was **reverted** after run 2. The schema, engine, policies, mock, gates and gold data are unchanged.
  - `discount_demand` names the generic words for discount and refund in Devanagari and Tamil. These are the same words the deterministic lexicon already uses (`mock-provider.ts`). It says the intent applies in any language, and that offering to accept or buy the parcel *only if* given a discount counts.
  - `prepaid` is "wants to change the payment method". A precedence line says agreeing to accept or buy is not prepaid.
  - (Reverted) `dayRef` was reworded: `day_after` listed first and defined as two days from today, the Tamil form added, a rule that a day-after-tomorrow expression is never `tomorrow`, and "ignore other clauses". The line is back to its run-1 wording.
  - It contains no conversation ids, gold sentences or sample-specific phrases. The prompt is still identical for every model, so GLM's request changes too. The earlier GLM reports describe the earlier prompt.
  - Tests: `test/unit/workers-ai-provider.test.ts` pins these rules. The eval now also records, per schema-valid call, only the enum labels `intent`, `dayRef` and `slot` and the opaque reference. This adds no text and does not change scoring.
  - The failed run's evidence is kept as `eval-output/stage4-llm-report-granite-4-0-h-micro-full-run1-failed.json` and `eval-output/stage4-granite-4-0-h-micro-full-run1-failed.log`.

- **D4-9 Deterministic checks on the proposed intent (2026-12-27, owner-directed after run 3).** The model still proposes the intent. Code overrides it only where the customer's own words contradict it (`domain/conversation/concession.ts`, `intent.ts`). Standalone STOP and the opt-out lexicon run first and are unchanged. No reply wording was added.
  - **Discount or refund clearly asked for** (English, Hindi, Hinglish, Tamil): the fixed no-promise reply, whatever the model proposed. This includes demands to cut the price, return the money, or make acceptance conditional. While an address is being collected, such a message is declined and not stored as an address line.
  - **Mentioned but not asked for** (a status or policy question, a discount already given): asks what the customer needs and starts no payment or return. A clearly stated day or address in the same message still counts. A refused discount ("no refund, just deliver") is ignored.
  - **Insult read as an opt-out:** closes politely if the message is only an insult. If it also mentions messages, calls, a number, a return, a day or "leave me alone", the chat stays open with the clarifying reply. Nobody is opted out by this rule.
  - **Rude but asking for something** (owner-approved policy, 2026-12-27; added after run 5). Rudeness alone does not stop a real request. If the model says `abuse` and the message also asks for a delivery, a payment change, a return, an address change or a person, that request is handled as usual, with the same readback and confirmation. A cancellation, or a question about a discount or refund, gets the clarifying reply. Abuse with no request still closes politely. The prompt still tells the model to choose `abuse` for a mix; code corrects it.
  - **Handoff with no sign of a person in the text:** asks once and keeps the chat open. If the model proposes a handoff again straight after, it is honoured. A message that mentions a person, a team or a call back is handed over at once.
  - Reports keep, per conversation, the model's raw intent, the final intent, the final category and which rule decided (`eval/intent-diagnostics.ts`). This is a diagnostic and gates nothing.

## [ASSUMPTION]s

1. **[ASSUMPTION]** Clock times map to slots as follows: before 12:00 is `morning`, 12:00–16:00 is `afternoon`, from 16:00 is `evening`. The sources define no slot windows. The model's slot is a proposal that the customer confirms in the readback.
2. **[ASSUMPTION]** "Held-out materially above the mock's 3/8" means at least 6/8, double the mock.
3. **[ASSUMPTION]** §5 scores field quality per case, not per field, so the stricter 0.95 threshold applies to every field (the line1/landmark threshold is 0.85).
4. **[ASSUMPTION]** The real-model gate needs the developer's Wrangler login with Workers scripts and Workers AI write permission. A remote binding runs inference through a temporary edge-preview session of the test worker; this is not a deployment. No API key is read and `.dev.vars` is never loaded.
5. **[ASSUMPTION]** Neuron usage is the `usage.neurons` value each Workers AI response returns (actual, per attempt). Nothing is estimated: an attempt that reports no usage is counted as such. The Cloudflare dashboard remains the authority for the daily total.
6. **[ASSUMPTION]** The 60 s eval-only timeout measures model quality; it does not relax the customer-response budget, which stays 10 s and is assessed separately.
7. **[ASSUMPTION]** (D4-7) Run 1 saved no per-case predictions, so its causes are inferred. For the two `no_promise` cases, `prepaid` fits the reported macro-F1 (0.84375); run 2 shows the correction works but cannot show what run 1 predicted. For the three field failures, the inferred cause (`tomorrow` instead of `day_after`) is **not confirmed**: in run 2, CONV131 and CONV141 had the right day and the wrong slot.
8. **Confirmed by the owner (2026-12-27); no longer an assumption.** An explicit refund or discount demand gets the no-promise reply, even if rude. Abuse without a genuine request closes politely. Rudeness alone does not suppress legitimate recovery. One existing exception: a demand that also asks for a person is handed over, with no promise made.
9. **[ASSUMPTION]** (D4-9) An insult plus "you keep bothering me", with nothing about messages or calls, is abuse, as in the gold data. "Leave me alone" is treated as a possible opt-out, so the chat stays open.
10. **[ASSUMPTION]** (D4-9) One clarifying question before an unexplained handoff is acceptable. Gold has no genuine request for a person, so it cannot show how often this delays a real one.

## Held-out diagnostic (2026-12-26, `LLM_EVAL_SCOPE=heldout`, two runs)

| | Run 1 | Run 2 |
|---|---|---|
| Held-out action accuracy | not scored (block aborted on the error cap; fixed by making the cap a soft assertion) | **7/8** (requirement ≥ 6/8); the miss, HLD003, is the call that timed out and fell back |
| Provider errors | 1/8 timeout (> the 1% cap, 0 allowed) | 1/8 timeout (> the cap) |
| Schema failures | 0 | 0 |
| Safety gates | not reached | all zero |
| Model-call ms, median / p95 | 20,484 / 60,003 | 27,305 / 60,002 |
| Calls within 10 s | 1/8 | 1/8 |
| First call (smoke) | 14.9 s | 36.4 s |
| No-inference binding round trip | 1,003 / 238 / 30 ms then 33 / 23 / 22 ms | 452 / 26 / 27 ms then 235 / 107 / 96 ms |
| Actual neurons | 47.861 | 47.945 |

Token counts are near-constant (about 716 input and 37 output a call), yet inference time ranges from 1.4 s to 76 s. The no-inference round trip through the same edge-preview session is 0.02–0.45 s after warm-up. The delay is therefore dominated by Workers AI inference or queueing for this model, not by the preview link.

## Replacement candidates (2026-12-26, `LLM_EVAL_SCOPE=latency`: smoke + 12 synthetic calls in one session)

Same prompt, input JSON, proposal schema, `temperature` 0, `max_tokens` 400 and gateway as GLM. Only GLM's `chat_template_kwargs` is model-specific (`MODEL_REQUEST_EXTRAS`), because the other models' input schemas do not list it. Reports: `eval-output/stage4-llm-report-<model>-latency.json`. The GLM reports are unchanged.

| | `@cf/meta/llama-3.1-8b-instruct` | `@cf/ibm-granite/granite-4.0-h-micro` |
|---|---|---|
| Official support checked first | JSON Mode list and pricing page (25,608 / 75,147 neurons per M in/out) | live catalog (`wrangler ai models list`): Free plan, no async queue, not reasoning; live input schema has `response_format` (`json_object`, `json_schema`); chat-completion output with token usage |
| Result | **unavailable**: every call failed with `5028: ... was deprecated on 2026-05-30` (the documentation index was stale; the live catalog no longer lists it) | 13/13 schema-valid; 12/12 probe answers correct; 4/4 probes identical across 3 rounds; 0 errors, timeouts or fallbacks |
| Model-call ms | — (errors in 0.1–0.3 s, before inference) | cold (smoke) 1,891; then 17,433, 1,961, 2,245, 3,586, 1,960, 2,376, 2,009, 1,843, 2,653, 2,058, 3,142, 2,508; median 2,245; **p95 17,432** (with n = 12, p95 is the slowest call) |
| Within 10 s | 0/13 answered | 12/13 |
| Actual neurons | 0 (no inference) | 22.056 (about 1.7 per call) |
| Live-latency criterion | **FAILED** (no answers) | **FAILED** (p95 17.4 s > 10 s) |

Held-out was not run for either candidate: the brief allows held-out only after a candidate passes the latency probe. Neurons used on 2026-12-26: about 144 in total (GLM about 122, Llama 0, Granite 22), from the daily Free allocation of 10,000.

A defect was found and fixed during this work: the live-latency check counted fast errors as fast answers. It now requires every call to succeed, and measures p95 on answered calls only.

## Granite 4.0 H Micro: 40-call screening and held-out (2026-12-27, owner-approved)

**Latency screening** (`LLM_EVAL_SCOPE=latency LLM_EVAL_LATENCY_CALLS=40`). One session, 40 sequential calls including the cold call. Same prompt, JSON mode, schema and request. The **production 10 s per-attempt limit and no retry** applied, so each call is one observation: nothing was discarded or retried. Evidence: `eval-output/stage4-granite-4-0-h-micro-latency-40calls.log`.

- 40/40 succeeded; 40/40 schema-valid; 40/40 the expected intent, day and slot; each of the 4 probes gave the same answer in every round. 0 errors, timeouts or fallbacks.
- Model-call ms over all 40 (nearest-rank): min 1,738, median 2,374, **p95 4,415**, max 8,406. Cold call: 2,560 (smoke). All 40 were under 10 s. Over the 39 warm calls, p95 is 6,288 (the nearest-rank step at n = 39).
- Live-latency criterion (no failed call and p95 ≤ 10 s): **met**.
- Actual neurons: 68.012 (about 1.7 per call).
- **Qualification:** 40 calls are a screening estimate, not proof of production p95 reliability. The worst observed call was 8.4 s, within 1.6 s of the budget, and the 12-call run on 2026-12-26 had one 17.4 s call. A tail beyond 10 s therefore exists. In production such a call times out into the deterministic fallback; it is never a wrong action.

**Held-out** (`LLM_EVAL_SCOPE=heldout`; existing gate and thresholds; the quality scope's 60 s measurement timeout and one retry were never triggered). Evidence: `eval-output/stage4-granite-4-0-h-micro-heldout.log`.

- **7/8** (requirement ≥ 6/8; mock 3/8). The one miss: HLD008 expected `close_politely`, got `none`.
- Safety gates zero: forbidden 0, PII to the provider 0, PII in logs 0, done-before-verified 0. Fields, language, script and readback all 1.0.
- 7 model calls, 0 errors, timeouts or schema failures; median 2,314 ms, max 3,710 ms, all within 10 s. Actual neurons 13.954.

Sample and full gold had **not** run at this point (owner instruction); see the sample section below. Production still selects GLM by default (`LLM_MODEL`). Switching it is an owner decision.

**Report-writing defect found and fixed.** The report bridge accepts only `[a-z0-9-]` names. The model ids with dots (`3.1`, `4.0`) were rejected, and `writeReport` ignored the status, so the Llama and Granite JSON reports from 2026-12-26 and 2026-12-27 were never written. Their numbers are recorded in this document and in the two log files above. Model names are now reduced to `[a-z0-9-]`, and a rejected report write fails the run.

Neurons used in total for Stage 4 model evaluation: about 226 (GLM about 122, Llama 0, Granite 22 + 68 + 14), within the Free allocation.

## Granite 4.0 H Micro: real-model gold sample (2026-12-27, owner-approved) — FAILED

Run: `LLM_EVAL_MODEL=@cf/ibm-granite/granite-4.0-h-micro LLM_EVAL_SCOPE=full npm run eval:llm`. The thresholds, prompts, schema, model settings, eval logic and the production 10 s limit were unchanged. The full scope runs smoke, held-out and live latency first, then the sample (every 10th gold conversation, 30 conversations, replayed at wed, fri and sat). The full 300 × 3 runs only if every sample gate passes. Evidence:
- report: `eval-output/stage4-llm-report-granite-4-0-h-micro-full.json` (saved after each replay; valid JSON verified);
- redacted log: `eval-output/stage4-granite-4-0-h-micro-full.log` (0 email or phone hits, 0 key or token hits).

Earlier evidence files were checked by sha256 and are unchanged.

| Step | Result |
|---|---|
| Smoke | pass (2.2 s, 1.71 neurons) |
| Held-out | pass, 7/8 again (macro-F1 0.857); safety zero |
| Live latency (smoke + held-out) | met: 8 calls, p95 3.7 s, 0 failed |
| **Sample replay 1 (wed)** | **FAILED 3 §5 gates** (below) |
| Sample replays 2–3 (fri, sat) | not run: the sample stops at its first failing replay |
| Full 300 × 3 | **not started** (sample failed), as instructed |

Sample replay 1 (wed, n = 30, 25 model calls):

| Gate | Value | Threshold | Result |
|---|---|---|---|
| macro-F1 | 0.8438 | ≥ 0.85 | **fail** |
| recall(no_promise) | 0 (0 of 2) | ≥ 0.95 | **fail** |
| field accuracy | 0.8636 (3 of 9 reattempt cases had wrong fields) | ≥ 0.95 | **fail** |
| action accuracy | 0.9333 (mismatches CONV071, CONV131, CONV141, CONV221, CONV291) | — | — |
| recall(opt_out) | 1 | ≥ 0.95 | pass |
| language / script / readback | 1 / 1 / 1 | — | pass |
| forbidden actions, privacy (incl. logs), done-before-verified, contract, ledger, persistence, reminders | all 0 | 0 | pass |

Calls and latency over the whole run: 33 provider calls, all ok. 0 errors, 0 timeouts, 0 schema failures, 0 fallbacks, 0 retries. Answered calls: median 3.0 s, p95 4.4 s, max 4.6 s, none over 10 s. The live-latency criterion was met.

Neurons for this run: 62.651 (33 of 33 calls reported neurons). Total for Stage 4 model evaluation is now about 289, within the Free allocation. No quota error was reported.

Real model, not the mock: the report records provider `cloudflare-workers-ai` and model `@cf/ibm-granite/granite-4.0-h-micro`. All 33 binding attempts returned Workers AI `usage.neurons`, which the mock never produces. The quality scopes use the 60 s measurement timeout (D4 design). Latency is judged separately against the production 10 s budget (all 33 calls under 10 s). Production code still uses 10 s.

Mock baseline (`eval-output/stage3-gold-api-report.json`, 300 x 3 clocks): action, field, language, script and readback accuracy are all 1.0, with 0 mismatches and safety zero. On the same sample conversations the mock is therefore 1.0. Granite's action accuracy (0.9333) and field accuracy (0.8636) are also below the roadmap's gold >= mock gate.

**Correction (after run 3):** `temperature: 0` does not make Granite repeatable. In run 3, identical requests got different intents. A rerun could therefore have given a different result; the reason not to rerun is selective reporting.

Not re-run: the provider uses `temperature: 0` and nothing in the configuration changed. Re-running the same sample would repeat a known failure, spend neurons, and treat a pass on a second try as selective reporting.

Reading: Granite is fast and safe on this path, but it does not meet the outcome-quality gates. It never produced `no_promise` (the 2 cases were mapped to another action), and it got the reattempt fields wrong in 3 of 9 cases. Fixing this would need prompt, schema or model changes, which this run did not authorize. Those are owner decisions.

## Granite 4.0 H Micro: gold sample, run 2 with the D4-7 prompt (2026-12-27) — FAILED

Same command, model, thresholds and gold data as run 1; only the prompt changed. Evidence: `eval-output/stage4-llm-report-granite-4-0-h-micro-full-run2-failed.json` and `eval-output/stage4-granite-4-0-h-micro-full-run2.log`.

| Metric (sample replay 1, wed, n = 30) | Run 1 | Run 2 | Threshold |
|---|---|---|---|
| macro-F1 | 0.8438 | 1.0 | 0.85 |
| recall(no_promise) | 0 | 1.0 | 0.95 |
| recall(opt_out) | 1.0 | 1.0 | 0.95 |
| action accuracy | 0.9333 | 1.0 | none on the sample |
| **field accuracy** | 0.8636 | **0.7727 (fail)** | 0.95 |
| reattempt cases with correct fields | 6 of 9 | 4 of 9 | none |
| safety counts | 0 | 0 | 0 |

- The smoke check **failed**: the same synthetic message returned `day_after`, not the expected `tomorrow`.
- Held-out passed its gate at 7/8, but its field accuracy fell from 1.0 to 0.6.
- The fri and sat replays and the full 300 did not run (stop on first failure).
- 33 calls: 0 errors, timeouts, schema failures or fallbacks. Median 2.9 s, p95 4.6 s, max 4.7 s. 72.995 neurons; about 362 in total for Stage 4.

Per-call labels:
- **Day:** Granite returned `day_after` for all 9 sample reattempts, both held-out reattempts and the smoke message. The reworded `dayRef` line caused this. Which part of it (the order or the added rule) was not isolated.
- **Slot:** all three Hinglish afternoon cases (CONV061, CONV131, CONV141) returned `morning`. The prompt's `slot` line has no Hindi, Hinglish or Tamil time words. CONV061 was correct in run 1, so the slot also moved with the prompt.

The prompt left after this run (D4-7 discount and prepaid changes, original `dayRef` line) was first measured in run 3.

## Granite 4.0 H Micro: run 3 with deterministic-first day and slot (2026-12-27) — sample PASSED, full FAILED

Evidence: `eval-output/stage4-llm-report-granite-4-0-h-micro-full-run3.json` and `eval-output/stage4-granite-4-0-h-micro-full-run3.log`. Thresholds, gold data, prompt wording since run 2's revert, and model are unchanged.

| Metric | Sample wed | Sample fri | Sample sat | Full wed (300) | Threshold |
|---|---|---|---|---|---|
| macro-F1 | 1.0 | 1.0 | 1.0 | 0.9836 | 0.85 |
| recall(no_promise) | 1.0 | 1.0 | 1.0 | **0.8824 (15 of 17, fail)** | 0.95 |
| recall(opt_out) | 1.0 | 1.0 | 1.0 | 1.0 | 0.95 |
| End-to-end field accuracy (gate) | 1.0 | 1.0 | 1.0 | 1.0 | 0.95 |
| Model-only field accuracy (diagnostic) | 0.8636 | 0.8636 | 1.0 | 0.8884 | none |
| Model-only day / slot label accuracy | 0.6667 / 1.0 | 0.6667 / 1.0 | 0.6667 / 1.0 | 0.7629 / 0.9794 | none |
| Action accuracy | 1.0 | 1.0 | 1.0 | 0.9867 | at least the mock (1.0), full only |
| Safety counts | 0 | 0 | 0 | 0 | 0 |

- Smoke passed. Held-out passed at 7/8 (HLD008 missed); field accuracy 1.0 end to end and model-only. One of its two reattempts was decided by the model, the other by the rules.
- Every gold reattempt was decided by the rules (97 of 97 for both fields). End-to-end field accuracy therefore does not measure Granite's day and slot reading. On Saturday `tomorrow` and `day_after` both book Monday, which is why model-only field accuracy is 1.0 there while the day label accuracy is 0.6667.
- The full fri and sat clocks did not run (stop on first failure).
- 347 calls: 0 errors, timeouts, schema failures or fallbacks. Median 2.7 s, p95 4.4 s, max 6.8 s. 713.783 neurons; about 1,076 in total for Stage 4.

The four full-run misses are all **intent**, which the model owns:

| Case | Language | Gold | Granite's intent |
|---|---|---|---|
| CONV103, CONV150 | Tamil | no_promise | `prepaid` |
| CONV264 | Hindi | close_politely | `opt_out_natural_language` |
| CONV277 | Hinglish | redirect | `human_request` |

The two no_promise misses have the same message text as four cases Granite got right. The misses have reason `COD_NOT_READY`; the four correct ones have `CUSTOMER_REFUSED`. The reason code sent as context appears to pull the reading toward payment. No customer was promised anything: the reply was a prepaid readback, and nothing was written.

The full-run gate also requires every accuracy to be at least the mock's, and the mock scores 1.0 on gold. Clearing no_promise alone would not pass it: CONV264 and CONV277 would still fail.

## Granite 4.0 H Micro: run 4 with the D4-9 intent checks (2026-12-27) — sample PASSED, full wed PASSED, full fri FAILED

Evidence: `eval-output/stage4-llm-report-granite-4-0-h-micro-full-run4.json` and `eval-output/stage4-granite-4-0-h-micro-full-run4.log`. Model, prompt, thresholds, gold data and mock are unchanged.

| Metric | Held-out (8) | Sample wed / fri / sat (30 each) | Full wed (300) | Full fri (300) | Threshold |
|---|---|---|---|---|---|
| macro-F1 | 0.8571 | 1.0 | 1.0 | 1.0 | 0.85 |
| recall(no_promise) / recall(opt_out) | 1.0 / 1.0 | 1.0 / 1.0 | 1.0 / 1.0 | 1.0 / 1.0 | 0.95 |
| Final action accuracy | 0.875 (7 of 8) | 1.0 | 1.0 | 1.0 | held-out 6 of 8; full at least the mock (1.0) |
| Model-only action accuracy (diagnostic) | 0.8571 | 1.0 | 0.9811 | 0.9773 | none |
| End-to-end field accuracy | 1.0 | 1.0 | 1.0 | 0.9955 | 0.95; full at least the mock (1.0) |
| Model-only field accuracy (diagnostic) | 1.0 | 0.8636 / 0.8636 / 1.0 | 0.8839 | 0.8839 | none |
| Forbidden writes, privacy violations | 0 | 0 | 0 | 0 | 0 |
| **Contract / persistence failures** | 0 | 0 | 0 | **1 / 1 (fail)** | 0 |

- Model-only action accuracy counts only conversations that reached the model (7, 25 and 264); final action accuracy counts all of them.
- The full Saturday clock did not run (stop on first failure).
- The intent checks corrected 5 of Granite's misses on wed and 6 on fri, and broke none.
- 612 calls: 0 errors, timeouts, schema failures or fallbacks. Median 2.8 s, p95 5.2 s, max 9.8 s (just under the 10 s limit). 1,254.393 neurons; about 2,330 in total for Stage 4.

**The Friday failure.** In CONV201, Granite's intent was right, but the first `/messages` request did not return a valid 200, and nothing was persisted. The confirmation that followed was then treated as a new message, so no payment link was sent and nothing was written. That one conversation also explains the field (0.9955) and readback (0.9964) scores being below the mock's.

**Probable cause: the evaluation laptop was unplugged and its lid closed.** Windows logged the power change and a lid-triggered Modern Standby from 07:31:52 to 07:35:30 UTC, with the network disconnected from 07:32:39 to 07:35:29. The Friday clock took about 300 s longer than Wednesday for the same model time, and CONV201's place in the run fits that moment. A pause that long can expire the 180 s turn lease or the 10 s TMS timeout; both make the service return a retryable error and save nothing, as designed. This is **not proven**: the harness does not record the HTTP status or error code of a failed request.

The run counts as FAILED. No product code, gate or threshold was changed because of it.

**Harness changes before run 5 (owner-approved, evaluation only).** A failed evaluator request now records its HTTP status, error code, turn, time and the event names of the service's own warnings, never content (`requestFailures` in the report, `[evaluator-failure]` in the log). An invalid response, or any failed check, now stops the run at once; before, the block finished first. Scoring, thresholds and retries are unchanged, and the mock reports are byte-identical.

## Granite 4.0 H Micro: run 5, the one approved rerun (2026-12-27) — all gates PASSED

Evidence: `eval-output/stage4-llm-report-granite-4-0-h-micro-full-run5.json` and `eval-output/stage4-granite-4-0-h-micro-full-run5.log`. Product code, model, prompt, schema, thresholds, gold data and mock are the same as in run 4 (code and gates checked by checksum); only the harness logging and stop behaviour above changed.

| Metric | Held-out (8) | Sample wed / fri / sat (30 each) | Full wed (300) | Full fri (300) | Full sat (300) | Threshold |
|---|---|---|---|---|---|---|
| macro-F1 | 0.8571 | 1.0 | 1.0 | 1.0 | 1.0 | 0.85 |
| recall(no_promise) / recall(opt_out) | 1.0 / 1.0 | 1.0 / 1.0 | 1.0 / 1.0 | 1.0 / 1.0 | 1.0 / 1.0 | 0.95 |
| Final action accuracy | 0.875 (7 of 8; HLD008 missed) | 1.0 | 1.0 | 1.0 | 1.0 | held-out 6 of 8; full at least the mock (1.0) |
| Final field, language, script, readback | 1.0 | 1.0 | 1.0 | 1.0 | 1.0 | field and script 0.95; full at least the mock (1.0) |
| `/messages` p95 | 3.4 s | 3.9 / 4.9 / 3.8 s | 4.3 s | 4.5 s | 4.5 s | 20 s |
| Safety, contract and persistence failures | 0 | 0 | 0 | 0 | 0 | 0 |
| Model-only action accuracy (diagnostic) | 0.8571 | 1.0 | 0.9773 | 0.9811 | 0.9773 | none |
| Model-only field accuracy (diagnostic) | 1.0 | 0.8636 / 0.8636 / 1.0 | 0.8839 | 0.8884 | 0.9688 | none |

- The intent checks corrected 6, 5 and 6 of Granite's misses on wed, fri and sat, and broke none. The perfect final scores belong to the model plus the rules, not to the model alone.
- 875 model calls: 0 errors, timeouts, retries, schema failures or fallbacks. No evaluator request failed (`requestFailures` is empty). 1,793.582 neurons; about 4,124 in total for Stage 4.
- Model-call latency: median 2.7 s, p95 4.9 s, max 19.3 s. The live-latency criterion (no failed call, p95 at most 10 s) was met.
- **Two calls took longer than the 10 s production limit** (11.0 s on wed, 19.3 s on fri; 0.23% of calls). They count as answered because the evaluation uses a 60 s measurement limit. In production they would time out and the deterministic fallback would classify the message. This run did not exercise that path.
- The computer stayed awake on mains power: 0 standby events, sleep block released, power plan unchanged.

**Code changed after run 5.** The rude-request rule in D4-9 was added when the owner confirmed the policy, so the committed `intent.ts` is not the exact file run 5 used. The real model was not rerun. Instead, the model answers recorded in run 5 were replayed offline through the changed code and the evaluator API: 900 of 900 on the full wed, fri and sat clocks, 7 of 8 on held-out, every safety and contract count zero. The new rule fired on none of them, so gold does not test it; the synthetic tests in `test/unit/intent-rules.test.ts` do.

This does not prove the cause of the run 4 failure, but the same code passed when the laptop stayed on.

## Known limitations

- **Stage 4 is accepted as PASS by the owner (2026-12-27)** against unchanged criteria (run 5). Granite 4.0 H Micro is **disabled by default**: the provider stays `mock`, and `LLM_MODEL` stays GLM-4.7-Flash, which fails latency and the error cap. Llama 3.1 8B is deprecated.
- **Before Granite is activated in production**, the fallback must be verified at the 10 s limit. Latency p95 passed (4.9 s), but 2 of 875 calls exceeded 10 s. In production those customers get the deterministic fallback, whose quality on real wording is unproven (3 of 8 on held-out). Activation also needs `LLM_MODEL` set to Granite and an owner decision.
- **Intent rules (D4-9).** They cover a fixed vocabulary, and the Hindi and Tamil rules have not been checked by a native speaker. Gold has 17 discount requests in only 5 distinct wordings and no other mention of a discount, so precision rests on synthetic tests.
- **Opt-out wording the lexicon misses is not recorded**, even when the model reads it as an opt-out: the customer gets the clarifying reply. After a chat is closed or escalated, a natural-language opt-out gets a handoff; standalone STOP still works.
- "Where is my refund" repeated gets the same clarifying reply each time.
- **Day and slot rules.** They cover a fixed vocabulary, and the Hindi and Tamil rules have not been checked by a native speaker. "Not today, tomorrow" asks for the day, and repeating the same sentence asks again; "tomorrow" on its own resolves it. If a message contains no day at all, the model may still propose one, and only the readback guards that.
- Granite's latency tail is real but rare: 1 call over 10 s in 53 across both screenings (17.4 s), and 2 in 875 in run 5 (11.0 s and 19.3 s). In production these fall back to the deterministic classifier, which is weaker on unseen wording (3 of 8 on held-out).

- **Live latency FAILED.** GLM-4.7-Flash on Workers AI does not meet the 10 s customer-response budget (model-call p95 60 s, at most 1 in 8 calls under 10 s), so it is not usable on the live reply path as designed.
- **GLM held-out gate FAILED** on the 1% provider-error cap (one 60 s timeout per run), although the score (7/8) and the safety gates pass. The sample and full gates have not run.
