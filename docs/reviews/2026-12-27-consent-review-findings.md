# Consent preference review: open findings (2026-12-27)

Reviewer's verdict: not ready. Code under review is uncommitted in `/home/aayush/projects/dr-wt/stage456` (branch `integration-4-5-6`).
"Reproduced" = by the reviewer, at function level. "Read" = from reading the code only. Nothing here is fixed yet. Verify each one, then fix it test-first.
Files: `src/domain/policy/contact-preference.ts` (CP), `src/domain/policy/stop.ts`, `src/domain/conversation/engine.ts` (`pref` branch), `src/domain/conversation/templates.ts`.

1. **Permanent opt-outs become short holds** (CP:42-49, 58, 65, 72; reproduced, new).
   `stop messaging me now`, `aaj ke baad message mat karo`, `आज के बाद मैसेज मत भेजो`, `don't contact me after today`: hold until 9 am tomorrow. `stop messaging me before I call the police`: 7-day hold. `don't message me now or ever again`: hold.
   Fix: `stop/quit ... now` and "after today / ke baad / के बाद" are never a bound; "ever" means opt-out; free-text bound only for `until/till`.
2. **Combined refusals lose the opt-out** (CP:51, stop.ts:24-28; reproduced, new).
   `don't contact me by phone or message`, `do not call me, text me or contact me`, `don't call me again or message`: no_call. `don't call me or send me messages`: matches nothing.
   Fix: a message word joined by comma/or/and after the call match means messages; add `send` to the combined patterns.
3. **"no" beside a preference is dropped, booking stays pending** (engine.ts; read, new).
   `no, don't call me` at a readback returns only the acknowledgement; a later `ok` executes the rejected action. `Don't call me` then `ok` (meant for the acknowledgement) also executes.
   Fix: process a "no" normally; otherwise repeat the readback after the acknowledgement.
4. **Call-only message becomes a global opt-out** (engine.ts; rest reproduced, effect read; already on HEAD).
   `Stop, don't call me`, `stop don't call me`, `don't call me. stop` leave `rest` = "stop", run as the STOP command. `don't call and message me instead` is a new false opt-out (stop.ts:26, reproduced).
   Fix: never run the STOP command on `rest`; exclude "instead/here" in stop.ts.
5. **Addresses corrupted** (CP:30; reproduced, new).
   `Flat 5 near bus stop ring road` becomes no_call with rest `Flat 5 near bus road`. `drop at the bus stop call me when you arrive` becomes no_call.
   Fix: "stop/quit" needs `calling/phoning/messaging...`; while an address field is awaited, read a preference only if it is the whole message.
6. **Ordinary requests read as preferences** (reproduced).
   no_call: `don't ring the bell, leave it with the guard`, `don't call it off`, `the driver never calls before coming`, `no call received, please deliver tomorrow`, `call na kare to ghar ke bahar rakh dena`, `if you don't call me I will miss it` (HEAD: opt-out). 7-day hold: `why don't you message me before coming`.
   Fix: reject other objects, a preceding subject, "if/why/agar", and "no call(s) came/received".
7. **Wrong end times** (`resolveBound`; reproduced, new; clock Wed 23 Dec 10:00 IST).
   `until Jan 5` and `until 5 days later`: 5 pm today. `raat 12 baje tak`: noon. `raat 2 baje tak`: 2 pm. `until 10 minutes`: 10 pm. `2 din tak`, `2 ghante tak`, `somvar tak`, `५ बजे तक`: 7 days, with the time left in `rest`.
   Fix: parse dates, durations, Hindi weekdays, Devanagari digits; night hours 12 to 4 are after midnight.
8. **Time-bound requests still opt out globally** (reproduced, already on HEAD, against policy 2).
   `aaj message mat karo`, `आज मैसेज मत भेजो`, and refusals with `for half an hour`, `for a month`, `on sunday`, `while i am at work`.
   Fix: add these bounds.
9. **`noCallNoted` over-promises** (templates.ts; read, new). "Noted: no phone calls" also covers the courier, but the wish only reaches the console, without "before 5 pm".
   Fix: say only that this chat won't call.

No defect found by reading: reminders re-check eligibility after a hold and do not spin; scope matches opt-out; a hold on the customer's own chat triggers no follow-up at its end.
Backtracking: worst case 5.8 ms on 2,000 characters.
Not run by the reviewer: any vitest. Left behind: `/tmp/prefrev.dmCKD4` in WSL.

The recovery/opt-out policy review (separate reviewer) had not reported when this was written.
