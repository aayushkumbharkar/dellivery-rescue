# Stage 5 decisions: customer chat

## Signed links

- Token: `b64url([1, tenantId, conversationId, expiresAt]) . b64url(HMAC-SHA256(CHAT_LINK_SECRET, "chat-link:v1." + payload))`, compared without early exit (`src/worker/chat/link.ts`).
- Link form: `/c#<token>`. The fragment is never sent to a server, so the token does not reach request logs; the UI sends it as `Authorization: Bearer`, and the API accepts it nowhere else. A `/c/<token>` address is replaced by `/c#<token>` in the browser before any API call (the page request itself has already carried it to the asset server, so only the fragment form is ever issued).
- **[ASSUMPTION]** A link lives 72 hours (`DEFAULT_CHAT_LINK_TTL_MS`).
- **[ASSUMPTION]** There is no per-link revocation. STOP, eligibility and case closure still apply on every turn; rotating `CHAT_LINK_SECRET` invalidates all links.
- Links are issued by the console only (operator session, own tenant): `POST /api/console/cases/:caseId/chat` starts the chat if the case has none, `POST /api/console/conversations/:id/link` needs an existing one. Both write a `console.chat_link_issued` audit row without the token. See the Stage 6 decisions. No unauthenticated route mints links.

## API

`src/shared/contracts/chat.ts`. Every route verifies the link first and looks the conversation up under the link's tenant only. Turns go through `handleMessage`; STOP is the literal `STOP` turn. The history shows customer, agent and operator messages, never `system` ones.

## Structured address form

`submitStructuredAddress` (`src/worker/conversations/service.ts`) applies all submitted fields in ONE turn under the turn lease, through `ConversationEngine.submitAddress`: no gateway or model call, the same pincode and serviceability checks, the same single readback, and a write only after a bare confirmation.

- Under the lease: if the conversation no longer takes an address, `409 ADDRESS_NOT_EXPECTED`; if it now needs a field the form did not send, `409 TURN_SUPERSEDED`. Nothing is recorded in either case.
- The submitted values are stored as one customer message (comma separated, encrypted like any message).
- The turn makes 5 TMS calls: eligibility before and before the reply (2 reads each) and one serviceability check.
- **[ASSUMPTION]** Form values are address data only: they are not read for STOP or opt-out wording.

## UI

- **[ASSUMPTION]** Interface strings in en, hi, hinglish and ta follow the conversation language; like the templates they need native-speaker review.
- The page claims nothing itself. The only success line is the `done` phase, which is the `verified_closed` state.
- **[ASSUMPTION]** The page refreshes every 10 s while visible, to show reminders and team messages. The read makes no TMS request.
- "Stop messages" asks once before sending STOP, because it cannot be undone from the chat.
- The view carries `readback` (the conversation version) while a readback is pending, and the page sends it back with the next message. A yes / no to an older readback gets `409 TURN_SUPERSEDED`, records nothing and refreshes the page. STOP and other messages are never refused for this.

## Openers (M3.1)

- Each of the five NDR reasons has its own opener in en, hi, hinglish and ta (`T.opener`). Before, only `ADDRESS_ISSUE` had one.
- **[ASSUMPTION]** `CUSTOMER_REFUSED` says the refusal may have been a mistake or someone else's, and offers a new day or a return.
- The opener is fixed text and is never sent to the model, so the Stage 4 evaluation is not affected.
- The wording needs native-speaker review.

## Starting a chat

- **[ASSUMPTION]** An operator (lead or admin) starts the chat and sends the link themselves. Nothing is sent automatically: no outbound channel (SMS, WhatsApp, email) is approved.
