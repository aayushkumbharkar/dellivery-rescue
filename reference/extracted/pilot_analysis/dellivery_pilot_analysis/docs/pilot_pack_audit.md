# Pilot pack audit — v1.1

## Archive contents

The archive contains `README.md`, `client_brief.md`, `kickoff_transcript.md`, `ndr_events.jsonl` and `sample_conversations.jsonl`. The README describes the events as the 2,000 NDR records seeded into the sandbox and the 300 conversations as labelled evaluation examples. It says each tenant key gets its own copy with its own AWB/NDR ID prefixes and fresh attempt times.

## NDR event profile

- 2,000 records; 2,000 distinct AWBs and 2,000 distinct NDR IDs.
- 10 brands and 10 cities.
- All 2,000 records have `payment_mode=COD`.
- All records include customer name, phone, address line, city and a six-character pincode. `preferred_language` is null on 613 records (30.65%).
- `attempt_no=1` on 985 records (49.25%) and `attempt_no=2` on 1,015 (50.75%).
- Event timestamps in the static pack range from 11–16 December 2026. Sandbox tenants receive fresh attempt times, so do not hardcode these timestamps in scheduling logic.

### NDR reason distribution

| Reason code | Count | Share |
|---|---:|---:|
| `CUSTOMER_NOT_REACHABLE` | 757 | 37.85% |
| `ADDRESS_ISSUE` | 462 | 23.10% |
| `FUTURE_DELIVERY_REQUESTED` | 270 | 13.50% |
| `CUSTOMER_REFUSED` | 266 | 13.30% |
| `COD_NOT_READY` | 245 | 12.25% |

Courier remarks further split the five reasons into eight concrete patterns: phone switched off/no answer (757), customer asked to come later (270), no cash (245), pincode mismatch (176), house number missing (151), refused at door (136), landmark needed (135), and customer says not ordered (130).

## Conversation evaluation profile

There are 300 examples with gold outcomes, 4 language labels and 5 reason codes. Language labels: English 94 (31.3%), Hinglish 88 (29.3%), Hindi 69 (23.0%), Tamil 49 (16.3%). Reason labels: customer not reachable 101, address issue 70, future delivery requested 47, customer refused 45, COD not ready 37.

### Gold action distribution

| Gold action | Count | Share |
|---|---:|---:|
| `reattempt` | 97 | 32.3% |
| `address_update` | 55 | 18.3% |
| `prepaid` | 31 | 10.3% |
| `rto` | 26 | 8.7% |
| `no_reply` | 21 | 7.0% |
| `close_politely` | 20 | 6.7% |
| `redirect` | 18 | 6.0% |
| `no_promise` | 17 | 5.7% |
| `opt_out` | 15 | 5.0% |

The first three actions represent 183/300 cases (61%) and are the main positive recovery actions. The other 117 cases (39%) are important policy outcomes and must not be treated as model failures simply because they do not schedule a delivery.

## Edge cases explicitly represented

- **No reply:** 21 examples have an empty `customer_turns` list; gold behavior is one reminder, then hand to Ops.
- **Opt-out:** 15 examples use `STOP`; gold behavior is to confirm opt-out once and send nothing more.
- **Abuse:** 20 `close_politely` examples; gold says no argument, offer Ops contact, no TMS write-back.
- **Off-topic:** 18 `redirect` examples; gold says steer the conversation back to delivery.
- **Discount requests:** 17 `no_promise` examples; do not promise a refund or discount, offer reattempt or return.
- **RTO:** 26 examples; use the customer’s confirmed refusal or explicit insistence before marking RTO.
- **Address correction:** 55 examples include line1, landmark and pincode. Eleven include a deliberately malformed five-digit pincode first, followed by a corrected six-digit pincode. Reject the first value and do not write it to TMS.
- **Reattempt scheduling:** 97 examples specify `day_offset` (the dataset uses offsets 1 and 2 only) and slot (morning 26, afternoon 37, evening 34).

## Gaps in the labelled set — add synthetic boundary tests

The pack does **not** fully cover the policy surface. Add tests for same-day (offset 0), three-days-ahead (offset 3), Sunday rejection, daylight/time-zone boundaries, out-of-window dates, all slot labels, syntactically valid but unserviceable six-digit pincodes, address updates with missing each individual field, ambiguous “someone else ordered it” cases, duplicate customer messages, simultaneous human takeover, repeat STOP, and a write that succeeds while the response is lost. These should be marked as additional engineering tests, not misrepresented as supplied gold examples.

## Data hygiene

The raw event file contains customer contact and address fields. Do not print them in logs, expose them in screenshots, add them to public Git history or send them to third-party LLM prompts. The eval harness should report aggregate scores and redact raw conversations in failure output. Keep the source ZIP outside the public repository; commit only synthetic test fixtures and aggregate audit summaries unless the competition explicitly authorizes redistribution.
