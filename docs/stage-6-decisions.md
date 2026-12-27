# Stage 6 decisions: Ops console

## Authentication (M5.6)

- **[ASSUMPTION]** Each operator signs in with a random 256-bit access key (`drk_…`), shown once at provisioning. D1 stores only `HMAC(IDENTITY_HMAC_KEY, key)` (`operator_credentials`). A password with a slow hash does not fit the Workers Free CPU limit. Rotating `IDENTITY_HMAC_KEY` invalidates every access key.
- Session: claims signed with `OPERATOR_SESSION_SECRET` (base64, 32 bytes), 8 h, cookie `dr_ops` (HttpOnly, Secure, SameSite=Strict, path `/api/console`). Each request reloads the user: tenant and role come from D1; disabled users and logged-out sessions (`session_epoch`) get 401. **[ASSUMPTION]** Logout ends all of that operator's sessions.
- State-changing requests need `Content-Type: application/json`, and `Sec-Fetch-Site`, when sent, must be `same-origin`/`none`.
- A missing or malformed session secret makes the console answer 503. **[ASSUMPTION]** `/api/ready` reports it only when set but malformed, so an unconfigured console cannot take the evaluator API down.
- There is no provisioning endpoint. `scripts/provision-operator.mjs` (`npm run operator:provision -- --tenant … --email … --name … --role …`) creates the user and credential in an existing tenant with `wrangler d1 execute` (local unless `--remote`) and prints the key once. It needs `IDENTITY_HMAC_KEY` in the environment (the Worker's value) and opens no env file. Script and Worker build the rows with the same `src/worker/console/provisioning.ts`.

## Customer chat links

- `POST /api/console/conversations/:id/link` returns `{path: "/c#<token>", expiresAt}` (72 h) for a conversation of the operator's tenant, after writing the audit row. The token is not stored or logged.
- **[ASSUMPTION]** Only `ops_lead` and `admin` may issue one: whoever holds the link sees the chat unmasked and can answer as the customer.
- `POST /api/console/cases/:caseId/chat` does the same from a case: it finds the case's chat or starts one with the tenant's stored TMS credential, through the normal `startConversation` checks (eligibility, opt-out, one chat per case). The case page has a button that shows the link and copies it.
- It refuses, with nothing sent: opted out, RTO verified, finished chat, `CHAT_NEEDS_REVIEW` (take over first), `CASE_SUPERSEDED` (the TMS now has a newer failed delivery).

## Masking and reveal (M5.2, M6.8)

- Masked at read time; nothing masked is stored. Messages go through the model boundary's tokenizer and guard; address-like text that cannot be parsed is withheld.
- **[ASSUMPTION]** In conversations that concern an address (reason `ADDRESS_ISSUE`, address collection or an address action), all inbound customer text and every address readback are withheld in the masked view.
- **[ASSUMPTION]** Masked view shows: name initials, last 2 phone digits, city, first 3 pincode digits.
- Reveal needs role `ops_lead` or `admin` and a reason code; the audit row is written before anything is returned.
- **Limitation:** free text can still name something no rule recognises (for example a relative's name).

## Takeover and release (M5.3)

- Takeover is allowed from live states, `escalated` and `needs_ops_review`; never when opted out, RTO-verified, closed, or superseded by a newer conversation. It is one conditional D1 batch, so two operators cannot both win.
- **[ASSUMPTION]** Release restores what was interrupted: the agent resumes (`awaiting_reply`) only if the conversation was live; `escalated` / `needs_ops_review` stay so; opted out → `opted_out`; a verified RTO, standing booking or operator write → `verified_closed`; closed NDR → `ineligible`.
- **[ASSUMPTION]** Only the holder releases; there is no lead override.
- Suppression, verified writes and RTO are decided inside the release UPDATE.
- **[ASSUMPTION]** If the holder's own write ended `needs_human_review`, release leaves the conversation in `needs_ops_review`, not with the agent.
- During a takeover a natural-language opt-out ("do not message me") is honoured like STOP, because no agent reads the message.
- The open case refreshes every 10 s while masked, so customer replies appear. A revealed case is not refreshed automatically.
- D1 is authoritative: if releasing the actor fails twice, the release still succeeds and the next customer turn frees the actor.
- Reminders are not re-armed. Operator messages are stored in the conversation; no channel delivery is made or claimed.
- **[ASSUMPTION]** Operator text containing refund, discount, free-delivery or cashback wording (4 languages) is refused (M6.3), negations included.

## Operator actions (M5.4)

- Brand `enabledActions`, pincode serviceability, then `ActionExecutor` with `createdBy: "operator"`.
- A live agent conversation on ANY case of the shipment must be taken over first (opt-out excepted).
- Recovery writes go to the shipment's newest case only (`CASE_SUPERSEDED` otherwise).
- An unresolved write (`needs_human_review`) sets the case to `needs_ops_review`.
- The TMS's own opt-out flag, read just before the write, also refuses a recovery write.
- An opt-out is recorded locally even with no usable TMS credential (`503 OPT_OUT_LOCAL_ONLY`).
- The console refuses recovery writes after an opt-out. Since the owner's policy 1 (2026-12-27) the executor, the guards and D1 refuse them too.
- RTO needs `confirm: true`. TMS `note` / `reason` are fixed strings, never operator free text.
- Each request id executes once. A repeat by the same operator with the same content returns the stored outcome (actions: from a `console.action_completed` audit row, without the payment link; messages: the stored message id). Different content, another operator, or a request with no recorded completion (still running, or failed part-way) gets `409 DUPLICATE_REQUEST`; check the case before sending it again with a new id. The UI keeps one id per submission until it gets an answer below 500.
- An opt-out without a phone identity is stored for the shipment only (owner decision of 2026-12-27; it was refused with `422 NO_CONTACT_IDENTITY` before). An opt-out that cannot be stored gets `503 OPT_OUT_NOT_RECORDED` and nothing is written.
- A verified operator address update also rewrites the local encrypted address. **Limitation:** an agent-verified address update does not yet.

## Metrics (M5.5)

Definitions follow `evaluation-plan.md` §2; cohort = cases **created** in the IST date range.

- **Rescued is effectively unmeasurable today.** No delivered status has been observed on the TMS (Q-T8), no poller reads shipments after closure and nothing writes `delivery_outcome`. If no booked shipment of the selected cohort has been read as delivered, the API returns `null` / `unavailable`, never 0. If a later read shows `DELIVERED`, the count is labelled partial coverage (a lower bound). A booking alone is never a rescue.
- **[ASSUMPTION]** Delivered = TMS status `DELIVERED` (any case). One delivery rescues only the latest booked attempt of the shipment, also when that attempt is outside the date range.
- **[ASSUMPTION]** Rescue rate = rescued ÷ cases. Reattempt success = rescued ÷ reattempts whose date has passed (address-only updates have no date and are excluded).
- **[ASSUMPTION]** Contact confirmed = the customer replied (link opens are not tracked), so it equals "engaged".
- **[ASSUMPTION]** Median averages the two middle values; p90 is nearest-rank. Resolution time starts at case creation.
- An RTO we verified is never also counted as reported by the TMS; one reported by the TMS counts once per shipment.
- Resolved: a `needs_human_review` action blocks it only until a later verified action.
- RTO share of cases is shown; RTO rate *impact* needs a cohort denominator we do not have.
- Cost uses `cost_events`; nothing writes them yet, so cost shows n/a.

## Limits

- **[ASSUMPTION]** "Silent mid-flow" = the customer replied, then nothing for 4 hours.
- The case view reads at most 3 conversations, the newest 15 ledger actions and 500 timeline events (D1 Free: 50 queries per request).
- Metrics load the whole cohort into the Worker; the Free CPU limit at pilot volume is unmeasured.
- All chats of a tenant share its TMS key: 20 requests a minute, 5 to 7 per customer turn. Beyond about 3 customer turns a minute a turn waits a few seconds and is then refused: nothing is recorded and the customer sends it again.
- When the cron recovers an interrupted write it records the outcome on the timeline (`stage: recovery`) and updates the shipment and case. The intermediate ledger states (pending, in flight, unknown) are shown in the action ledger, not on the timeline.
- Recovery never re-sends a write after an RTO (`failed`, `RTO_TERMINAL`), and a recovered booking never overwrites a verified RTO in our copy. After an opt-out it only settles what the TMS had already received (`docs/contact-policy.md`).
- Recovery handles one action per cron run (every 5 minutes) to stay within the D1 query limit. One that throws is logged, goes to the back of the queue and, after an hour, sends its case to Ops. If the timeline / case update itself fails after the ledger row is final, a later run records it once (`docs/contact-policy.md`).
- An action of another tenant is recovered with that tenant's own credential, never the deployment key; with no usable credential it goes to `needs_human_review` without a TMS call.
- Call-only and time-bound wishes are not an opt-out, during a takeover or otherwise (owner policy 2). Operator messages wait for the end of a hold (`409 CONTACT_HOLD`) or until the customer takes it back. The case view shows both.
- The agent re-checks takeover (in D1, then with the actor) and opt-out immediately before each write.
- A takeover during a turn whose TMS write already landed leaves the ledger verified but that turn uncommitted (Stage 3 behaviour, unchanged).

## Public demo (27 December 2026)

- **[ASSUMPTION] A separate demo tenant.** The demo operator works in `dellivery-demo`, not in `dellivery-evaluator`: evaluator cases can hold real sandbox keys, and an operator there could write with them. `dellivery-demo` is refused as `TMS_TENANT_ID` and `EVAL_TENANT_ID`.
- **[ASSUMPTION] A simulated TMS.** The demo tenant's only credential selects `DemoTms`, a Durable Object that answers the TMS routes from synthetic data. Client, guards, ledger, consent rechecks and verification read are unchanged. The shared TMS request budget does not apply, because no TMS is called.
- **[ASSUMPTION] Open to anyone.** `POST /api/demo/chats` needs no login, creates one synthetic case and returns a 24-hour link to that chat. It allows 120 new cases an hour and exists only with `DEMO_ENABLED=true`.
- **Shared operator.** The demo tenant also has one `ops_lead` with an access key. Its holders share the account, so signing out ends every session of that account.

### Guest console (28 December 2026)

- **[ASSUMPTION] Entry without a key.** `POST /api/console/guest` creates a separate `ops_agent` in `dellivery-demo` for each visitor. M5.6 still holds: every other console route answers 401 without a session. The request body is not read, and a valid session is never replaced.
- **Operator sign-in has its own page.** Without a session, `/console` shows only the demo entry; operators use `/console/operator-login`. This only tidies the public page: the login API is unchanged and is what protects access.
- **How a guest is recognised.** By the user id prefix `gst_`, which only the server assigns, so no migration was needed. Each request checks the stored tenant, role and creation time (two hours) and `DEMO_ENABLED`, whatever the session token says.
- **Abandoned takeovers.** When a guest has signed out or expired, the next takeover first releases the conversation in the normal way. The cron does the same for up to two conversations on each run that neither polls nor recovers a write.
- **Credentials.** The demo tenant accepts only the simulator's key, and no other tenant accepts that key. This is checked on writing and on reading.
- **Not limited.** Guest reads are not rate limited.

### Guest limits (28 December 2026)

This replaces the first limits (10 sessions an hour per network, and one counter for the changes of all guests). Those refused ordinary visitors: an office shares one address, and one busy visitor used up everybody's changes.

**[ASSUMPTION] Limits**

| What is counted | Limit | Why |
|---|---|---|
| New sessions per network (IPv4 address or IPv6 /64) | 100 an hour | A class, an office or an event behind one address |
| New sessions overall | 1,000 an hour and 3,000 a day | A session writes about 7 D1 rows, and removing it about 7 more. The Free plan allows 100,000 rows a day |
| Changes per guest | 60 a minute and 600 in two hours | Far above what a person does by hand; stops a script |

- **No counter for the changes of all guests.** Each guest has their own Durable Object, so guests cannot use up each other's allowance. The trade-off is that there is no exact cap on the changes of all guests together.
- **What counts as a change.** A takeover, a release, a message or a case action that has passed every check and is about to be written. Reading, invalid or forbidden requests, repeated request ids and re-entering with a valid session cost nothing.
- **All or nothing.** A refused session takes no place in either counter. A place is given back when the change or session did not happen.
- **Why a Durable Object counts.** Cloudflare's rate-limit binding counts per location and is documented as approximate. If the limiter itself fails, the guest gets 503 and nothing is changed.
- **Answers.** `GUEST_SESSION_LIMIT` and `GUEST_CHANGE_LIMIT` (429), `GUEST_LIMITER_UNAVAILABLE` and `DATABASE_BUSY` (503). Each has `Retry-After` and says what to do.
- **Clean-up.** The cron deletes up to 50 guests per run whose session ended more than an hour ago and who never changed anything. A guest's first change writes the audit row `console.guest_active`; those guests are kept, because the timeline and audit refer to them.
- **Separate limit.** Starting demo chats is still limited to 120 an hour for all visitors (`DEMO_BUSY`).

### Database load (28 December 2026)

A load test on Cloudflare showed that D1, not the limiter, refused work when many guests acted at once ("D1 DB is overloaded").

- **Cause.** The metrics query read every message of the tenant once for every case: 1.6 million rows and 335 ms for one call at 502 cases. With the join order fixed it reads 17,583 rows in 21 ms. A test checks the query plan.
- **Fewer calls.** Independent reads of a request travel in one D1 batch (`src/worker/db/read-retry.ts`).
- **Reads are repeated** up to four times, after growing random pauses, when D1 is overloaded.
- **Writes are repeated only where a second run changes nothing**, because a version, a lease, an unused request id or a new row id decides it. Any other write fails at once with `DATABASE_BUSY`. TMS writes are not affected: the executor's own rules still decide about them.
- **Opt-out check.** Just before a TMS write the executor now asks for the opt-out and the takeover together, so that neither answer ages while it waits for the other.

Results of the last two runs, on a separate Worker and database, from one computer:

| Phase | Succeeded | p50 / p95 |
|---|---|---|
| 50 sessions at once | 100 of 100 | 0.9 / 1.1 s |
| 50 guests, each a full workflow at once | 1,000 of 1,000 requests | 1.0 / 2.1 s |
| 600 requests at once (400 reads, 200 changes) | 1,199 of 1,200 | 1.4 / 7.9 s |

The one refusal was a booking (`DATABASE_BUSY`). About 600 requests at the same moment is therefore the edge of what one D1 database on this plan takes. No request below a limit got a 429.
