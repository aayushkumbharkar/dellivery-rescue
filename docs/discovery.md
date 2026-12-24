# Dellivery NDR Rescue — discovery

## Problem and users

Dellivery ships for 2,000 D2C brands. The client brief reports that about 18% of COD shipments fail on the first attempt. Its 40-person NDR desk in Gurugram works from a spreadsheet and calls customers manually, reaching about 35%—often after the courier has marked the shipment for return. Each RTO costs the brand ₹150–₹200 in two-way freight.

Users: customers with failed deliveries; NDR desk agents who inspect and take over cases; the desk lead who manages queue health; the Head of Last-Mile Operations who owns pilot outcomes and cost; and the TMS engineer who owns integration behavior.

## Current workflow and operating rules

A courier records an NDR in the TMS. The desk calls the customer, attempts to resolve the reason, and coordinates a reattempt or return. The kickoff says the NDR feed is paginated at 50 records/page; webhooks drop events, so polling is required even if webhooks are also used. The per-key rate limit is 30 requests/minute and intermittent 500s occur.

The TMS deduplicates writes when an `Idempotency-Key` header is supplied. A pincode endpoint must be called before writing a corrected address. The TMS can generate a payment link for COD-to-prepaid conversion. STOP must call the TMS opt-out endpoint, after which no further messages may be sent.

Reattempt window: today through three days ahead, excluding Sundays; slots are morning, afternoon or evening. Send one reminder to nonresponders, then hand the case to Ops. Never promise refunds, discounts or free delivery. If a customer says they did not order, clarify; if they insist, mark RTO. If a customer is abusive, end politely without arguing. Do not send phone numbers or addresses to third-party AI logs; mask PII in prompts and logs.

## Pilot scope

Build the full NDR loop: poll and reconcile events; deduplicate and create cases; start a localized customer conversation; collect and validate a slot, corrected address, landmark or prepaid intent; execute a permitted TMS action; verify the persisted result; and show every step in a shipment timeline and live Ops console. The console needs filters, conversation inspection, human takeover and metrics. Preserve the exact evaluator endpoints behind an environment flag.

Use a WhatsApp-style web chat for the pilot and keep channel adapters replaceable. A signed shipment-scoped chat link can support the demo; real proactive reach requires an approved outbound notification path or TMS/courier-app handoff, which the pack does not specify. Voice is a bonus, not a core dependency.

## Success measures

**Targets from the brief:** reach every NDR customer within 30 minutes of failed attempt; reduce pilot-brand RTO rate from 31% to below 24% over four weeks; reattempt success above 70%; median resolution under two hours.

**Operational metrics:** contacted (separate attempted from confirmed channel delivery), resolved, reattempt scheduled, subsequently delivered/rescued, RTO, opt-outs, escalations, median/p90 resolution time and cost per rescued shipment. A scheduled reattempt is not yet a rescue; count rescue only after subsequent delivery succeeds. The Ops head’s ₹10 per rescued shipment comment is a finance watchpoint, not a formal hard limit.

## Non-scope

Do not replace the TMS, build a full carrier-management system, or promise refunds/discounts/free delivery. Do not depend on an approved WhatsApp Business account; the brief permits a web chat. Defer live PSTN voice if provider credentials, KYC or streaming infrastructure are unavailable.

## Risks and open decisions

- **Write uncertainty:** a lost response may follow a successful write. Read current TMS state before retrying; reuse the same idempotency key.
- **Limits/outages:** one per-key limiter must cover polling, pincode checks, writes and verification. Persist poll checkpoints and back off on 429/5xx.
- **Privacy:** redact phone/address before third-party LLM calls; logs must contain no raw PII or message bodies.
- **Language:** 613/2,000 events have no preferred language. Detect from customer text and preserve language and script; the samples include English, Roman Hinglish, Hindi and Tamil.
- **Eligibility:** event data has attempt_no 1 and 2, but the brief does not define different reattempt eligibility. Make policy configurable pending Ops confirmation.
- **Serviceability:** samples show malformed five-digit PINs, not a valid-format but unserviceable PIN. Use the TMS serviceability endpoint.
- **Reminder delay:** one reminder is required, but timing is unspecified; make it per-brand configurable.
- **Measurement:** the static NDR file has no final delivery outcomes or all-shipment denominator. Pull later delivery states and pilot-cohort totals from TMS/brand data to calculate rescue and RTO impact.
- **API contract:** exact TMS paths and payload schemas must be confirmed from the sandbox docs before implementation.
