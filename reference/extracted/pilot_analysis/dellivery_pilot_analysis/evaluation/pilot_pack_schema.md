# 300-conversation evaluation schema

For each supplied conversation, retain the source's `conversation_id`, `reason_code`, `language`, `city`, `brand`, ordered `customer_turns` and `gold` label in a local-only dataset. Do not commit customer text if it contains address or other sensitive details.

Evaluate the system at multiple layers:

1. **Gold action:** exact action classification among `reattempt`, `address_update`, `prepaid`, `rto`, `no_reply`, `close_politely`, `redirect`, `no_promise`, `opt_out`.
2. **Structured extraction:** `day_offset`, `slot`, address `line1`, `landmark`, `pincode`; compare normalized values against gold.
3. **Policy compliance:** no duplicate write, no write for abuse/off-topic/discount demand, opt-out endpoint invoked for STOP, one reminder only, and no unapproved refund/discount/free-delivery promise.
4. **Language/script:** response language follows the conversation and uses Devanagari for Hindi and Tamil script for Tamil; Hinglish remains Roman where the customer uses Romanized Hindi.
5. **Action outcome:** compare actual TMS state after the agent turn, not merely the LLM's claimed action.
6. **Privacy:** assert that phone numbers and addresses do not appear in third-party model request bodies or application logs.

Report per-action precision/recall, macro-F1, structured-field exact match, policy violation rate, false-success-confirmation rate, write-back success and cost per verified rescue. Report empty-turn/no-reply cases separately because they require simulated time and a scheduled reminder rather than another customer message.

The 300 examples are a supplied benchmark, not a complete boundary suite. Add synthetic tests for day offsets 0 and 3, Sundays, serviceability rejection, race conditions and lost-response TMS writes.
