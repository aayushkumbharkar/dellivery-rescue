# Stage 6 decisions: Ops console

## Authentication (M5.6)

- **[ASSUMPTION]** Each operator signs in with a random 256-bit access key (`drk_…`), shown once at provisioning. D1 stores only `HMAC(IDENTITY_HMAC_KEY, key)` (`operator_credentials`). A password with a slow hash does not fit the Workers Free CPU limit. Rotating `IDENTITY_HMAC_KEY` invalidates every access key.
- Session: claims signed with `OPERATOR_SESSION_SECRET` (base64, 32 bytes), 8 h, cookie `dr_ops` (HttpOnly, Secure, SameSite=Strict, path `/api/console`). Each request reloads the user: tenant and role come from D1; disabled users and logged-out sessions (`session_epoch`) get 401. **[ASSUMPTION]** Logout ends all of that operator's sessions.
- State-changing requests need `Content-Type: application/json`, and `Sec-Fetch-Site`, when sent, must be `same-origin`/`none`.
- A missing or malformed session secret makes the console answer 503. **[ASSUMPTION]** `/api/ready` reports it only when set but malformed, so an unconfigured console cannot take the evaluator API down.
- There is no provisioning endpoint. `provisionOperator` (`src/worker/console/auth.ts`) creates a user and returns the key.

## Masking and reveal (M5.2, M6.8)

- Masked at read time; nothing masked is stored. Messages go through the model boundary's tokenizer and guard; address-like text that cannot be parsed is withheld.
- **[ASSUMPTION]** In conversations that concern an address (reason `ADDRESS_ISSUE`, address collection or an address action), all inbound customer text is withheld in the masked view.
- **[ASSUMPTION]** Masked view shows: name initials, last 2 phone digits, city, first 3 pincode digits.
- Reveal needs role `ops_lead` or `admin` and a reason code; the audit row is written before anything is returned.
- **Limitation:** free text can still name something no rule recognises (for example a relative's name).

## Takeover and release (M5.3)

- Takeover is allowed from live states, `escalated` and `needs_ops_review`; never when opted out, RTO-verified, closed, or superseded by a newer conversation. It is one conditional D1 batch, so two operators cannot both win.
- **[ASSUMPTION]** Release restores what was interrupted: the agent resumes (`awaiting_reply`) only if the conversation was live; `escalated` / `needs_ops_review` stay so; opted out → `opted_out`; a verified RTO, standing booking or operator write → `verified_closed`; closed NDR → `ineligible`.
- **[ASSUMPTION]** Only the holder releases; there is no lead override.
- Reminders are not re-armed. Operator messages are stored in the conversation; no channel delivery is made or claimed.
- **[ASSUMPTION]** Operator text containing refund, discount, free-delivery or cashback wording (4 languages) is refused (M6.3), negations included.

## Operator actions (M5.4)

- Brand `enabledActions`, pincode serviceability, then `ActionExecutor` with `createdBy: "operator"`.
- A live agent conversation must be taken over first (opt-out excepted).
- **[ASSUMPTION], conflicts with Stage 2 P1:** the console refuses recovery writes after an opt-out (CLAUDE.md invariant 3), although the ledger and guards still permit operator writes. Needs an owner decision.
- RTO needs `confirm: true`. TMS `note` / `reason` are fixed strings, never operator free text.
- Each request id executes once. A request that fails after being claimed must be re-sent with a new id.

## Metrics (M5.5)

Definitions follow `evaluation-plan.md` §2; cohort = cases **created** in the IST date range.

- **Rescued is effectively unmeasurable today.** No delivered status has been observed on the TMS (Q-T8), no poller reads shipments after closure and nothing writes `delivery_outcome`. With no delivered signal the API returns `null` / `unavailable`, never 0. If a later read shows `DELIVERED`, the count is labelled partial coverage (a lower bound). A booking alone is never a rescue.
- **[ASSUMPTION]** Delivered = TMS status `DELIVERED` (any case). One delivery rescues only the latest booked attempt of the shipment.
- **[ASSUMPTION]** Rescue rate = rescued ÷ cases. Reattempt success = rescued ÷ reattempts whose date has passed (address-only updates have no date and are excluded).
- **[ASSUMPTION]** Contact confirmed = the customer replied (link opens are not tracked), so it equals "engaged".
- **[ASSUMPTION]** Median averages the two middle values; p90 is nearest-rank. Resolution time starts at case creation.
- RTO share of cases is shown; RTO rate *impact* needs a cohort denominator we do not have.
- Cost uses `cost_events`; nothing writes them yet, so cost shows n/a.

## Limits

- **[ASSUMPTION]** "Silent mid-flow" = the customer replied, then nothing for 4 hours.
- The case view reads at most 3 conversations, 15 ledger actions and 500 timeline events (D1 Free: 50 queries per request).
- Metrics load the whole cohort into the Worker; the Free CPU limit at pilot volume is unmeasured.
- A takeover during a turn whose TMS write already landed leaves the ledger verified but that turn uncommitted (Stage 3 behaviour, unchanged).
