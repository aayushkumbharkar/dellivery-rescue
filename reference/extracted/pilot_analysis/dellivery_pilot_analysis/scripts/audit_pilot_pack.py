#!/usr/bin/env python3
"""Aggregate-only audit of Dellivery pilot ZIP; never prints customer PII."""
from __future__ import annotations
import argparse
import collections
import json
import zipfile
from pathlib import Path


def read_jsonl(raw: bytes):
    return [json.loads(line) for line in raw.decode("utf-8-sig").splitlines() if line.strip()]


def pct(n: int, total: int) -> float:
    return round(100 * n / total, 2) if total else 0.0


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("zip_path", type=Path)
    args = parser.parse_args()
    with zipfile.ZipFile(args.zip_path) as archive:
        events = read_jsonl(archive.read("ndr_events.jsonl"))
        conversations = read_jsonl(archive.read("sample_conversations.jsonl"))

    reason_counts = collections.Counter(x["reason_code"] for x in events)
    remark_counts = collections.Counter(x["courier_remark"] for x in events)
    language_counts = collections.Counter(x["language"] for x in conversations)
    action_counts = collections.Counter(x["gold"]["action"] for x in conversations)
    event_language_counts = collections.Counter(
        x["customer"].get("preferred_language") or "missing" for x in events
    )
    attempt_counts = collections.Counter(x["attempt_no"] for x in events)
    reject_pin_count = sum(
        bool(x["gold"].get("must_reject_pincode")) for x in conversations
    )
    summary = {
        "ndr_event_count": len(events),
        "distinct_awb_count": len({x["awb"] for x in events}),
        "distinct_ndr_id_count": len({x["ndr_id"] for x in events}),
        "brand_count": len({x["brand"] for x in events}),
        "city_count": len({x["address"]["city"] for x in events}),
        "payment_modes": dict(collections.Counter(x["payment_mode"] for x in events)),
        "reason_counts": dict(reason_counts),
        "reason_percentages": {k: pct(v, len(events)) for k, v in reason_counts.items()},
        "courier_remark_counts": dict(remark_counts),
        "attempt_counts": dict(attempt_counts),
        "preferred_language_counts": dict(event_language_counts),
        "conversation_count": len(conversations),
        "conversation_language_counts": dict(language_counts),
        "gold_action_counts": dict(action_counts),
        "gold_action_percentages": {k: pct(v, len(conversations)) for k, v in action_counts.items()},
        "no_reply_count": sum(not x["customer_turns"] for x in conversations),
        "pincode_rejection_cases": reject_pin_count,
        "duplicate_awbs": len(events) - len({x["awb"] for x in events}),
        "duplicate_ndr_ids": len(events) - len({x["ndr_id"] for x in events}),
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
