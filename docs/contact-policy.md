# Contact policy: opt-out, no-call, hold

Owner decisions of 2026-12-27. Policy 1 replaces Stage 2 P1.

| The customer says | Meaning | Effect |
|---|---|---|
| `STOP` alone, or as a separate command at the end of a message, with or without punctuation ("wrong number. stop", "tomorrow evening STOP") | permanent opt-out | nothing more is sent or booked |
| "Stop messaging me now", "unsubscribe", "don't message me", the Hindi / Hinglish / Tamil equivalents | permanent opt-out | same |
| No calls **and** no messages ("don't call or message me") | permanent opt-out | same |
| "Leave me alone", "remove my number", "take me off your list", rude or not | permanent opt-out | same |
| "Stop it" | not an opt-out | handled as an ordinary message |
| "Stop, don't call me", "Don't call me" | `no_call` preference, no end | the web chat and the recovery go on |
| "Don't call me before 5 pm" | `no_call` preference until that time | same |
| "Don't message / contact me until 5 pm" | `hold` until that time | we do not write first until then |
| "near bus stop, Ring Road" and other places with "stop" in them | nothing: it is address text | handled as an address |

## Policy 1: an opt-out overrides recovery

- **Recorded first.** The opt-out is stored before the turn waits for its lease, the TMS or the provider. It survives a TMS outage, a missing credential and a provider that is not configured.
- **Fails closed.** If it cannot be stored, the request ends with `503 OPT_OUT_NOT_RECORDED`: nothing is confirmed, sent or written, and the sender is asked to send it again. The same holds for an operator's opt-out.
- **Checked at the write.** `ActionExecutor` asks `ActionLedger.optedOut` before every TMS write (first attempt, retry and cron recovery, for the agent and operators alike) and again in the client's `beforeSend` hook, after any wait for the rate limiter and directly before `fetch`. A write stopped there has the outcome `not_sent`. The TMS's own `opted_out` flag, read fresh, counts too.
- **Checked at the reply.** An agent reply or an opener is committed only if no opt-out exists, in the same D1 transaction. Otherwise the turn ends without a message.
- **Confirmed once.** The customer gets one fixed confirmation as soon as the opt-out is stored, also while the TMS is down or an operator has the chat. `customer_opt_outs.confirmed_at` records it, claimed in the transaction that stores the message; a repeated STOP is silent.
- **Closed and finished chats** (owner decision B, replaces the silence of Stage 3 D3-11). A new STOP is stored and gets the same one confirmation. Nothing else happens: the chat is not reopened, and there is no model call, reminder, recovery or TMS call, the TMS opt-out included. A closed case is one the TMS reports closed, an RTO, or a chat we finished (booked or closed politely). A chat waiting for Ops, handed off or taken over is not closed: its STOP is still passed to the TMS.
- **Pending bookings.** An opt-out ends the conversation with nothing pending. A "no" to a readback cancels it too: a later "yes" books nothing.
- **Scope.** Production: tenant + brand + HMAC of the phone. Production without a known phone: tenant + shipment (owner decision; D1 refuses such a row if it carries a contact). It covers that shipment only, and the console says "this shipment only". Evaluator tenants: always one shipment (D-2).
- **A write already submitted** keeps its real outcome:
  - landed: `verified` in the ledger, on the timeline and in the shipment mirror, but not announced to the customer;
  - definitely not applied (rejected, rate limited): `cancelled`, code `OPTED_OUT`;
  - ambiguous and not visible on the read: it stays `unknown`, is not sent again, and the cron settles it on a fresh read after the lease;
  - TMS unreadable: `needs_human_review`, as before;
  - on the timeline an unresolved write is `action_unknown`, never refused or failed. If the turn's last eligibility check cannot be made, no reply is sent but the outcome of the write is kept.
- Reminders are suppressed at fire time and inside the update that would send them.
- The TMS is told at the time of the opt-out. If that fails, a repeated STOP or an operator opt-out retries it; there is no background retry (unchanged, Stage 3 risk).
- A STOP that arrives while another turn holds the chat is stored and effective at once, but answered `409 OPT_OUT_SAVED` (the chat page says that the request is saved). The confirmation comes with the customer's next message, whatever it says; the TMS is told by the next STOP. If the customer never writes again, the opt-out holds but no confirmation is sent: nothing is sent to an opted-out customer first.
- Cron recovery never sends a booking again after an operator took the chat over or the customer wrote again (`CONVERSATION_MOVED_ON`). `conversations.customer_wrote_at` is stamped even when the message is refused (chat busy, TMS down); then nobody has handled it, so the booking is not sent (`CUSTOMER_WROTE_AGAIN`) and the case goes to Ops. While a customer's turn is running, recovery leaves the shipment for the next run.
- A confirmed write that recovery gives up always reaches a person: an expired date (never changed), a refusal by the TMS, used-up attempts, or an unreadable row after one hour. A rate limit is not a refusal: it is tried again later. The exceptions change nothing for Ops: a verified RTO, an opt-out, or a chat someone has already moved on.
- An operator's write is checked again for another holder at the moment of sending. If its result is still open, the console says it may still go through, not that it failed. A row that cannot be read or handled goes to the back of the queue for 15 minutes. A finished write whose case never heard of it is recorded after 5 minutes (looked for during 2 hours), once, and never over a newer read of the shipment.
- Cron recovery uses each tenant's own TMS credential and does not need the deployment's main key.

## Policy 2: preferences that are not an opt-out

`src/domain/policy/contact-preference.ts` reads them with rules, never with the model. Only the preference words are removed; the rest of the message is handled as usual, after one acknowledgement. Stored in `contact_preferences` (migration 0006), scoped like an opt-out. An opt-out in the same message wins, so "Don't call me before 5 pm STOP" is an opt-out.

- A hold ends at its time, or when the customer explicitly takes it back ("you can message me now") or sets another. An ordinary message ("ok thanks") does not end it. Calls and messages are taken back separately, and nothing here lifts an opt-out.
- A hold blocks messages we would send first: openers (`409 CONTACT_HOLD`, no chat is stored, also when the hold lands while the opener is being sent; starting an existing chat again does not repeat its opener), the reminder (moved to the end of the hold) and operator messages.
- `no_call` changes nothing today, because the product makes no calls. The acknowledgement therefore speaks for this chat only and names the time. The case view shows the wish and its end. Any voice channel must check it.
- A "yes" next to a preference is not a bare confirmation: nothing is executed, and the readback is repeated.

**[ASSUMPTION]**s:
1. The agent may answer a message the customer sends during a hold: that is a reply, not outreach. An operator message is not told apart from outreach, so it waits for the end of the hold.
2. "Don't call me before 5 pm" ends at the next 5 pm; it is not a daily rule.
3. A day without a time ends at 9 am IST. An hour without am / pm is the next such hour. "Now", "today" and "at night" last until 9 am the next day.
4. A bound we cannot read ("until I am back") gives a hold with no end: it never lapses by itself, and the customer is asked until when. Only their answer or an explicit permission ends it.
5. When calls and messages are refused together *with a time*, it is a hold until then, not an opt-out.
6. A final "stop" counts in any case, with or without punctuation (owner decision A). Place words, stop types ("bus", "last"), verbs ("did not stop") and, in a short message, unknown names before it make it part of the sentence; the word lists in `stop.ts` decide. `docs/stage-1-decisions.md` D-2 has the addendum.
7. "in hospital STOP" is an opt-out, "deliver to the bank STOP" is not: after a verb of delivery the word reads as a place name. The customer is answered and can still send STOP.
8. Recovery handles one action per cron run, and every third run only polls (so 8 an hour, and a row waits at most one extra run), so that a run stays within the 50 D1 queries of the Free plan.
9. The two acknowledgements need native-speaker review, like the other templates.
