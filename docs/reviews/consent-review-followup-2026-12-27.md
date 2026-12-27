# Consent review follow-up, 2026-12-27

Second independent consent review of the uncommitted work on `integration-4-5-6` (HEAD `5020652`). The first is `2026-12-27-consent-review-findings.md`. The recovery review of the same day is `recovery-review-followup-2026-12-27.md`.

**Partial.** The reviewer lost access to the worktree part-way and ran nothing: every finding was reasoned from the source. Status per finding is tracked in the last section.

## Findings as reported

### Blockers

1. **An address ending in "S.T. stop" is a permanent opt-out.** `src/domain/policy/stop.ts`, `hasStopSentence`. The text is split on every ".", which leaves " stop" as a sentence of its own. The `PLACE` check is not applied on that path. It also fires when the message answers the landmark question.
   - `Near S.T. stop`, `Dadar T.T. Stop`, `Opp. stop`
2. **A delivery complaint is a permanent opt-out.** `contact-preference.ts`, `NO_NOUN` and `refusals()`. Absence of contact is read as a wish.
   - `The driver never came, no calls, no messages.`, `Driver sent no messages`, `I see no messages`
   - Related: `Nobody came, no phone call` stores an endless `no_call`.

### Important

3. **Opposite or unrelated meanings opt out.** `stop.ts` patterns; `contact-preference.ts` `STOP` / `STOP_DOING`, `NOT_A_WISH`.
   - `Please don't stop messaging me`, `Why did you stop messaging me?`, `I don't want to opt out`, `You don't message me when you come`, `Your drivers do not message me`
4. **Temporary holds become permanent opt-outs**, depending on wording or word order. `contact-preference.ts` `SOFT`, `LOCAL`, `HI_TIME.fill`.
   - `Don't message me before lunch`, `... before I'm back` (while `... until I'm back` is a hold)
   - `message mat karna aaj`, `message mat karo abhi`, `मैसेज मत करना आज` (while `aaj message mat karna` is a hold)
   - `5 baje tak aap mujhe message mat karna` (a hold without "aap")
   - `Don't message me, until 5 pm` (a hold without the comma)
5. **A separate final STOP is missed, and place names are taken for it.** `stop.ts` `FINAL_STOP_CLAUSE`, `FINAL_STOP_WORD`, `PLACE`.
   - Missed: `Please STOP`, `Come after 5 PM STOP`, `DELIVER TOMORROW STOP`, `Cancel this STOP`, `I don't want that STOP`, `Wrong address STOP`, `Deliver to my house tomorrow STOP`, `please stop`, `deliver tomorrow stop`, `ok come tomorrow—STOP`
   - False: `गांधी चौक बस STOP`, `shivaji chowk STOP`
6. **Plain refusals are missed.** `stop.ts` patterns; `contact-preference.ts` `STOP_DOING`, `HI_DO`, `DEV_DO`, `LOCAL_CORE`, `TA_NO`.
   - English: `Stop messages`, `I don't want any messages`, `I don't want calls or messages`, `Neither call nor message me`
   - Hinglish: `message mat kro`, `message nahi chahiye`
   - Hindi: `मैसेज मत कीजिये`, `मैसेज मत भेजिये`, `मैसेज भेजना बंद कर दीजिए`, `मैसेज भेजना बंद कर दो`, `मैसेज नहीं चाहिए`
   - Tamil: `மெசேஜ் வேண்டாம்`, `மெசேஜ் அனுப்ப வேணாம்`, `மெசேஜ் அனுப்புவதை நிறுத்துங்கள்`
7. **A stored STOP is never confirmed in a closed or finished chat.** `service.ts` `runTurn`: an active chat whose NDR the fresh read shows closed, and `closed_polite` / `verified_closed` / ineligible chats.

### Minor

8. **Any later message ends a hold in that conversation.** `d1-contact-preferences.ts` `HELD_SQL` (`p.set_at >= last_inbound_at`): `Don't message me until 5 pm`, then `ok thanks`.
9. **A hold that lands while the opener is being sent does not stop it.** `service.ts` `startConversation`: the opener's transaction tests only `SUPPRESSED_SQL`.

## Not reviewed

- Replies after a STOP that arrives during an active turn (`service.ts` from about line 900).
- Reminders and escalation timers, takeover and release.
- Operator messages (`operator-actions`, `operator-send`, `takeover-rules`).
- `engine.ts`, `templates.ts`, the routes, and the UI and API wording of shipment versus customer scope.
- The tests, including tests that assert less than their names claim.
- `docs/contact-policy.md` and `docs/reviews/`: whether the earlier consent findings are closed.
- Full conversation and worker-level behaviour.

## Documentation discrepancies

- `docs/contact-policy.md` said a final STOP counts with or without punctuation. Finding 5 contradicts it.
- It said places with "stop" in them are never an opt-out. Findings 1 and 5 contradict it.
- It said a closed or ineligible chat stays silent (Stage 3, D3-11). Decision B replaces that.
- Its assumption 1 (a later message ends the hold in that chat) is replaced by the owner's instruction: only an explicit change ends a hold.

## Owner-approved decisions (2026-12-27)

**A. Lower-case terminal stop.** A standalone terminal `stop` is a permanent global opt-out regardless of capitalization or the ordinary text before it. No capitals or preceding full stop are required.
- Opt-out: `Deliver tomorrow stop`, `Come after 5 PM STOP`, `Wrong address STOP`, `Cancel this STOP`.
- Never: `Near S.T. stop`, `Shivaji Chowk STOP`, `गांधी चौक बस STOP`.
- No naive sentence splitting or broad occurrence matching: terminal commands are distinguished from address and place-name content.

**B. Closed and finished conversations.** Every successfully persisted new STOP event receives exactly one deterministic confirmation, even in closed or finished conversations. Persist first; confirm only after that; do not reopen the conversation, call AI, or start recovery, reminders or TMS writes; duplicate delivery, retries and repeated processing never create a second confirmation.

Also stated by the owner:
- Absence of calls or messages is not a request not to be contacted. Negated opt-out phrases are not opt-outs. Temporary holds never become permanent.
- A later ordinary message does not end an active hold unless the customer explicitly changes that preference.
- Consent is rechecked immediately before every outbound opener, reply, reminder, operator message and TMS write.
- Shipment and customer scope stay isolated; persistence failure fails closed; address extraction and masking keep legitimate place names.
