# Dellivery NDR Rescue — pilot-pack analysis

This bundle contains source-grounded discovery and implementation notes derived from `dellivery_pack_v1.1.zip` (README, client brief, kickoff transcript, 2,000 NDR events and 300 gold-labelled conversations).

## Contents

- `docs/discovery.md` — discovery note, kept intentionally short for the M1 requirement.
- `docs/pilot_pack_audit.md` — data profile, gold outcome distribution, edge cases and implications.
- `docs/implementation_contract.md` — end-to-end behavior and acceptance criteria mapped to M1–M6, G1–G2 and bonuses.
- `docs/voice_research.md` — current open-source Indic TTS candidates and an India telephony integration path.
- `docs/tms_contract_pending.md` — what the kickoff confirms and what still requires the sandbox API docs.
- `scripts/audit_pilot_pack.py` — standard-library audit script; it does not print customer PII.
- `evaluation/pilot_pack_schema.md` — proposed gold-evaluation dimensions.

## Important data handling

Do not commit the original pilot ZIP or raw JSONL data to the public repository. It contains customer contact and address fields. Keep it in a local, access-controlled location; use a `.gitignore` rule for raw data. The audit script emits aggregate counts only.

## Source limitations

The TMS sandbox docs page could not be fetched from this environment because DNS resolution for the supplied CloudFront host failed. Exact API paths and payload schemas are therefore deliberately left unclaimed in `docs/tms_contract_pending.md`.
