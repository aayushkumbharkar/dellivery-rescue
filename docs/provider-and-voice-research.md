# Hosting, AI-provider and voice research (Stage 0.5, checked 2026-12-23)

**Evidence level:** every item here is **researched from official documentation** and none of it is verified live.
- Pages were fetched on 2026-12-23 through a summarizing fetch tool, so numbers that a decision depends on should be re-read on the linked page before money is committed.
- No accounts were created, no credits were used and nothing was deployed.
- Items marked **[UNK]** could not be confirmed from an official page.

## 1. Hosting

### 1.1 Free-tier limits (official docs)
| Item | Free | Source |
|---|---|---|
| Workers requests | 100,000/day (reset 00:00 UTC) | https://developers.cloudflare.com/workers/platform/limits/ |
| Workers CPU per HTTP request / per Cron run | **10 ms** (I/O wait not counted) | same |
| HTTP wall-clock while the client is connected | No hard limit | same |
| `waitUntil` after the response | 30 s | same |
| Subrequests per invocation | 50 external, 1,000 to Cloudflare services | same |
| Cron Triggers | 5 per account. The finest documented schedule is every minute. Times are UTC. | same; https://developers.cloudflare.com/workers/configuration/cron-triggers/ |
| Static assets | Free and unlimited requests; 20,000 files, 25 MiB per file | https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/ |
| Durable Objects | **Available on Free (SQLite-backed only, since 2025-04-07)**. 100k requests/day; 13,000 GB-s/day duration billed at 128 MB per active object; 5M rows read and 100k written per day; 5 GB. CPU 30 s per request. Alarms: one per object, at-least-once delivery, retried with backoff. Alarms are not explicitly listed for Free but are not excluded [UNK]. | https://developers.cloudflare.com/durable-objects/platform/pricing/ ; …/platform/limits/ ; …/api/alarms/ |
| D1 | 500 MB per DB; 5 GB per account; 10 DBs; **5M rows read and 100k rows written per day** (queries error until 00:00 UTC when exceeded). Reads count scanned rows, and index writes count extra. | https://developers.cloudflare.com/d1/platform/limits/ ; …/d1/platform/pricing/ |
| Queues | Free: 10,000 operations/day, 24 h retention | https://developers.cloudflare.com/queues/platform/pricing/ |
| Hyperdrive | Free: 100k queries/day, about 20 connections | https://developers.cloudflare.com/hyperdrive/platform/pricing/ |
| Neon Free | **100 CU-hours per month per project.** Scale-to-zero after 5 min idle, which can't be disabled on Free. 1 GB storage, 5 GB egress. Pooled connections via PgBouncer (transaction mode, no session advisory locks). Serverless driver works from Workers. | https://neon.com/pricing ; https://neon.com/docs/introduction/plans ; https://neon.com/docs/introduction/scale-to-zero ; https://neon.com/docs/connect/connection-pooling ; https://neon.com/docs/serverless/serverless-driver |
| Workers Paid (fallback only) | $5/month. CPU 30 s default; lifts the daily caps | https://developers.cloudflare.com/workers/platform/pricing/ |

### 1.2 Usage calculation (our profile)
**TMS budget**, verified live at 30 per window:
- A full open-NDR poll is 40 calls, so **polling every minute is impossible**.
- A full poll every 15 min averages about 2.7 calls/min.
- Lighter checks between full polls (first or last page plus webhook-triggered `?awb=` lookups) add a few calls.
- **Proposed schedule:** full reconcile every 15 min, a webhook-triggered lookup within seconds, and a 1–2 page incremental check every 2 min. This needs ≤ 4–5 calls/min and leaves ≥ 15/min for conversations at a 20–24/min target.
- An evaluation turn uses ≤ 3 TMS calls. Each run gets its own key, so its budget is separate.

**Workers requests:** cron runs plus about 1,800 evaluation turns plus UI traffic is under 10k/day. Console polling must be throttled (≥ 10 s), or a single open tab adds about 8,600 requests/day.

**Durable Object requests:**
- About 7k/day for limiter calls on the poll schedule above, plus about 5.4k for an evaluation run, plus about 2k for conversation turns. That is far below 100k.
- **Duration:** the limiter must *reserve a slot and return the wait time* rather than hold requests open. If it held them, a single always-active limiter object would use about 10.8k of the 13k GB-s/day by itself.

**D1 writes:** upserting all 2,000 NDRs on every poll would be about 192k writes/day at a 15-minute cadence, which **exceeds the 100k/day quota**.
- **Rule:** store a content hash and write only new or changed NDRs.
- Initial load: 2,000 rows plus indexes (about 6–8k row-writes) per tenant.
- Each evaluation tenant seeds nothing until its conversations start. AWB lookups are lazy.

**CPU, 10 ms:** parsing one 50-record page (about 23 KB of JSON) is expected to fit, but this is unmeasured. **Mitigation:** cron only pokes a Durable Object (30 s CPU), and polling, parsing, LLM-response handling and policy all run inside Durable Objects. If a measurement in Stage 2 exceeds the limit, the fallback is Workers Paid at $5/month, which needs owner approval.

**Neon Free:** polling every 5–15 min keeps the compute awake about 24 h/day, which is 0.25 CU × 720 h ≈ **180 CU-h, over the 100 CU-h limit**. The compute would be suspended around day 16–22. On top of that, Neon still needs Durable Objects or an equivalent for the limiter and the timers.

### 1.3 Recommendation [PROP]
**Cloudflare Workers, with D1 for records, Durable Objects for the per-key limiter, per-conversation actors and reminder alarms, a Cron Trigger as a light kick, and static assets for the two SPAs.**

Neon is rejected: compute hours run out, it adds a second vendor, and it would still need Durable Objects. Queues are not needed, because DO alarms plus the D1 ledger act as the outbox.

Everything the evaluator needs runs on Free. The only realistic paid trigger is the 10 ms CPU limit, which Stage 2 must measure on a deployed skeleton on Day 2.

## 2. AI provider

### 2.1 Candidates (official pages)
| | Anthropic `claude-haiku-5-5` | Google `gemini-3.8-flash` | Sarvam `sarvam-105b` |
|---|---|---|---|
| Price (in/out per M tokens) | $0.10 / $0.50 (≤ 100k context) | $0.75 / $3.75 until 31 Dec 2026, then **$1.50 / $7.50** | ₹10 / ₹25 + GST (introductory pricing through the end of 2026) |
| Estimated cost of a 6-turn conversation (9k in / 1.2k out) | about $0.0017 | about $0.011, then $0.0225 | about ₹0.12 |
| Structured JSON | GA: `output_config.format` json_schema; strict tools | Supported | `json_schema`; `strict` defaults to false |
| Tool calling | Yes | Yes | Yes (OpenAI-style) |
| Indic statement | Hindi 96.6% of English on Global-MMLU. **Tamil not listed. Romanized and code-mixed input not mentioned.** | Not stated | "10 Indian languages + English, native, romanized and code-mixed". **Hindi and Tamil not individually named.** |
| Training on API data | No, without express permission | Free tier: **yes, with possible human review; don't submit personal info.** Paid: no. | **Opt-in by default** (train unless you opt out) |
| Retention | Not retained by default, except for listed "covered" models (Haiku 5.5 is not one of them). 30 days is the upper bound per the privacy center. | Paid: logged "for a limited period" | 30 days after last access; logs 1 year; may be transferred outside India |
| Free tier | **None** ($5 minimum purchase) | Yes, but unusable for customer data | ₹100 in credits |
| From Workers | HTTPS POST | HTTPS POST | HTTPS POST |
| Sources | https://platform.claude.com/docs/en/about-claude/pricing · …/build-with-claude/structured-outputs · …/build-with-claude/multilingual-support · …/manage-claude/api-and-data-retention · https://platform.claude.com/docs/en/models/overview | https://aistudio.google.com/docs/pricing · https://aistudio.google.com/docs/models/gemini-3.8-flash · https://aistudio.google.com/docs/terms | https://docs.sarvam.ai/api/token-factory/models/sarvam-105b · https://docs.sarvam.ai/api/getting-started/pricing · https://www.sarvam.ai/privacy-policy |

No vendor publishes latency figures or Indic-script token counts. **Both must be measured in Stage 1/4.** The model overview also lists `claude-sonnet-5-6` ($2/$10) as the current Sonnet.

### 2.2 Recommendation [PROP]
- **Primary: `claude-haiku-5-5`.** It is the cheapest, structured output is GA, no training happens on API data, and the default retention fits the brief.
  - **Escalation:** `claude-sonnet-5-6` for low-confidence turns, only if the evaluation shows a gain.
  - **Risks:** Tamil and Hinglish quality is undocumented, so measure it on the 300 conversations plus paraphrases.
  - **It needs a paid API key** (≥ $5). This is the only paid dependency, and it is not avoidable with any provider whose free terms permit customer data.
- **Fallback: `gemini-3.8-flash` on the paid tier only.** The free tier is prohibited for customer messages under its own terms.
- **Sarvam:** an evaluation comparator only, after training opt-out.
- **No-key mode:** the provider adapter is an interface with a deterministic rule-based classifier (the dataset's cue lexicon) and a mock. Live LLM integration is **not verified** until a key exists.

The architecture limits the LLM to intent, language and a field-to-placeholder mapping, with masked inputs. Templates produce all safety-critical replies, so a model swap does not affect safety gates.

## 3. Voice (bonus)

### 3.1 Components (official repos and model cards)
| Component | Hi/Ta | Streaming | License | Hardware | Source |
|---|---|---|---|---|---|
| Maya `maya2-native` TTS | Both (CER hi ~1.5%, ta ~4.4%) | Yes (PCM 24 kHz, HTTP/WebSocket) | Apache-2.0 code and weights (codec CC-BY-4.0) | **NVIDIA GPU ≥ 8 GB, CUDA 12.8, Linux** | https://github.com/MayaResearch/maya2-native · https://huggingface.co/maya-research/maya2-native |
| VEXYL-TTS (wraps indic-parler-tts) | Both | **No** (whole WAV) | Apache-2.0 | 3–4 GB VRAM or 4–6 GB RAM. 1–6.6 s per utterance on an RTX 5070. | https://github.com/vexyl-ai/vexyl-tts |
| ai4bharat/indic-parler-tts | Both | Not documented | Apache-2.0, gated (the card says gated; VEXYL says it isn't) | 0.9B parameters | https://huggingface.co/ai4bharat/indic-parler-tts |
| ai4bharat/IndicF5 | Both | No | MIT, gated; needs reference audio | n/s | https://huggingface.co/ai4bharat/IndicF5 |
| bodhan-ai/indic-speak | Both | n/s | Indic Open Model License; **hosted-API use needs sign-off** | 3B parameters | https://huggingface.co/bodhan-ai/indic-speak |
| ASR ai4bharat/indic-conformer-600m-multilingual | Both (22) | n/s | MIT (an older repo says CC-BY-4.0 [UNK]) | 600M parameters, GPU ONNX | https://huggingface.co/ai4bharat/indic-conformer-600m-multilingual |
| ASR bodhan-ai/indic-transcribe-core | Both, plus code-mixed | Batch | Indic OML; **hosted-API use needs sign-off** | ~9 GiB GPU | https://huggingface.co/bodhan-ai/indic-transcribe-core |

None of these runs inside Workers, and every realistic real-time option needs a GPU.

### 3.2 Exotel
- **Voicebot applet / Connect Voice AI:** two-way WebSocket. Base64 16-bit mono PCM at 8 kHz by default (16/24 kHz optional) in 20 ms-multiple frames. Events: `connected/start/media/dtmf/stop/mark`, plus `clear` for barge-in.
  - One page says "PCM or mulaw" [UNK].
- **Outbound:** `POST /v1/Accounts/{sid}/Calls/connect` on `api.in.exotel.com`, with `StreamType=bidirectional`.
  - **The feature must be enabled by Exotel support.**
- **Trial:** 7 days, calls to whitelisted numbers only. Whether streaming is available on a trial is not stated.
- **KYC:** going live needs a business PAN and company documents, and review takes 2–3 days. Sign-up as an individual is not described.
- Sources:
  - https://developer.exotel.com/docs/agentstream/stream-voicebot-applet
  - https://docs.exotel.com/exotel-agentstream/connect-voice-ai-api
  - https://developer.exotel.com/docs/getting-started/trial-account
  - https://developer.exotel.com/docs/faqs/account-setup

### 3.3 Recommendation [PROP]
1. Keep four separate interfaces: `Telephony`, `ASR`, `TTS` and the existing conversation actor. Voice turns enter the same policy, ledger and STOP path.
2. **Build:** a **clearly labelled simulation** ("SIMULATED: no live telephony, ASR or TTS"). It replays Exotel's documented `media` frame protocol over a WebSocket. Caller turns are text or pre-transcribed WAVs, and bot audio is skipped or comes from pre-rendered clips. This tests the adapter at zero cost.
3. **Live voice stays BLOCKED** until the owner provides an Exotel business account, gets AgentStream/Voicebot enabled and whitelists a number, and supplies a GPU host. The candidate stack would then be Maya for TTS plus IndicConformer for ASR. Voice must never be used after STOP, after takeover, or on a closed case.
