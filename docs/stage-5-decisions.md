# Stage 5 decisions: customer chat

## Signed links

- Token: `b64url([1, tenantId, conversationId, expiresAt]) . b64url(HMAC-SHA256(CHAT_LINK_SECRET, "chat-link:v1." + payload))`, compared without early exit (`src/worker/chat/link.ts`).
- Link form: `/c#<token>`. The fragment is never sent to a server, so the token does not reach request logs; the UI sends it as `Authorization: Bearer`. `/c/<token>` is also accepted.
- **[ASSUMPTION]** A link lives 72 hours (`DEFAULT_CHAT_LINK_TTL_MS`).
- **[ASSUMPTION]** There is no per-link revocation. STOP, eligibility and case closure still apply on every turn; rotating `CHAT_LINK_SECRET` invalidates all links.
- No HTTP route mints links: an unauthenticated one would hand out conversations. `createChatLink` is for an authenticated sender (console / outbound channel), which does not exist yet.

## API

`src/shared/contracts/chat.ts`. Every route verifies the link first and looks the conversation up under the link's tenant only. Turns go through `handleMessage`; STOP is the literal `STOP` turn. The history shows customer, agent and operator messages, never `system` ones.

## Structured address form

No engine or service change. See the header of `src/worker/chat/address.ts`.

- One composed message when the existing cue grammar reads back exactly the submitted values without changing the language (typical: line1 contains a number and no landmark-like part).
- Otherwise, or when the engine is already asking for a field, one turn per field through `extract.ts` state-directed capture.
- Every address turn uses the local rule classifier in place of the configured provider, so form text is never sent to a model.

**Limitations**

- Field-by-field from an idle conversation is four turns of about four TMS reads each. With the 18-per-minute interactive budget it can stop part-way with `503 TMS_RATE_LIMITED`; the stored fields remain and resubmitting finishes it.
- The check of which field is being asked happens before `handleMessage` takes the turn lease. A concurrent turn can move the conversation in between; the value is then processed as free text by the local classifier (never a model, never a write without a readback and yes).
- The durable fix is one service operation that applies all fields in a single leased turn.

## UI

- **[ASSUMPTION]** Interface strings in en, hi, hinglish and ta follow the conversation language; like the templates they need native-speaker review.
- The page claims nothing itself. The only success line is the `done` phase, which is the `verified_closed` state.
- **[ASSUMPTION]** The page refreshes every 10 s while visible, to show reminders and team messages. The read makes no TMS request.
- "Stop messages" asks once before sending STOP, because it cannot be undone from the chat.
- A quick-reply "Yes" confirms whatever readback is pending on the server. Another tab or a team member could have replaced it since the last refresh; the API has no "confirm this readback" reference yet.
