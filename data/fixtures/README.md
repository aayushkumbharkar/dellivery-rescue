# Synthetic fixtures

Fabricated data only: every name, address, landmark and pincode here is invented.
Safe to commit. The real pilot pack lives in `data/raw/` (gitignored) and is never copied here.

- `synthetic_conversations.jsonl` — gold-format smoke set covering every outcome category in all
  four languages (incl. a 5-digit pincode correction and a no-reply case). Asserted in CI.
- `heldout_paraphrases.jsonl` — phrasings deliberately NOT in the pilot pack. Reported, not asserted:
  it measures how far the Stage 1 mock lexicon generalises (it is expected to miss several).
