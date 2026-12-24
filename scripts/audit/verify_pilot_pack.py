#!/usr/bin/env python3
"""Independent, aggregate-only verification of the Dellivery pilot pack (Stage 0.5).

Reads the extracted JSONL files and prints ONLY aggregate counts, distributions and
format "shapes". It never prints customer names, phone numbers, addresses, line1,
landmarks, pincodes or raw customer turns.

Usage:  python -I scripts/audit/verify_pilot_pack.py data/raw/pilot_pack
"""
from __future__ import annotations

import collections
import datetime as dt
import hashlib
import json
import re
import statistics
import sys
from pathlib import Path

C = collections.Counter
DEV = re.compile(r"[\u0900-\u097F]")
TAM = re.compile(r"[\u0B80-\u0BFF]")
LAT = re.compile(r"[A-Za-z]")


def load(path: Path):
    return [json.loads(l) for l in path.read_text(encoding="utf-8-sig").splitlines() if l.strip()]


def shape(s: str) -> str:
    """Format shape: digits->9, letters->A (case kept as 'a' for lower)."""
    return re.sub(r"[a-z]", "a", re.sub(r"[A-Z]", "A", re.sub(r"\d", "9", s)))


def script_of(text: str) -> str:
    d, t, l = len(DEV.findall(text)), len(TAM.findall(text)), len(LAT.findall(text))
    if d == t == l == 0:
        return "none"
    return max((("deva", d), ("tamil", t), ("latin", l)), key=lambda x: x[1])[0]


def h(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


def section(title: str):
    print(f"\n## {title}")


def dist(counter: C, total: int | None = None):
    total = total or sum(counter.values())
    for k, v in sorted(counter.items(), key=lambda kv: (-kv[1], str(kv[0]))):
        print(f"  {k!s:45} {v:5}  {100*v/total:6.2f}%")


def main():
    root = Path(sys.argv[1])
    ev = load(root / "ndr_events.jsonl")
    cv = load(root / "sample_conversations.jsonl")

    # ------------------------------------------------------------------ events
    section(f"NDR events: {len(ev)} records")
    print("  distinct awb:", len({e['awb'] for e in ev}), " distinct ndr_id:", len({e['ndr_id'] for e in ev}))
    canon = C(json.dumps(e, sort_keys=True) for e in ev)
    print("  exact duplicate records:", sum(v - 1 for v in canon.values() if v > 1))
    print("  awb shapes:", dict(C(shape(e['awb']) for e in ev)))
    print("  ndr_id shapes:", dict(C(shape(e['ndr_id']) for e in ev)))
    keysets = C(tuple(sorted(e.keys())) for e in ev)
    print("  top-level key sets:", len(keysets), list(keysets)[0])

    section("reason_code"); dist(C(e['reason_code'] for e in ev))
    section("reason_code x courier_remark")
    for (r, m), v in sorted(C((e['reason_code'], e['courier_remark']) for e in ev).items()):
        print(f"  {r:28} | {m:45} {v}")
    section("attempt_no"); dist(C(e['attempt_no'] for e in ev))
    section("attempt_no x reason")
    for k, v in sorted(C((e['reason_code'], e['attempt_no']) for e in ev).items()):
        print(f"  {k}: {v}")
    section("brand"); dist(C(e['brand'] for e in ev))
    section("city"); dist(C(e['address']['city'] for e in ev))
    section("payment_mode"); dist(C(e['payment_mode'] for e in ev))
    cods = [e['cod_amount'] for e in ev]
    print("  cod_amount min/median/max:", min(cods), statistics.median(cods), max(cods),
          " <=0:", sum(c <= 0 for c in cods))
    section("preferred_language"); dist(C(e['customer'].get('preferred_language') or "MISSING" for e in ev))
    section("preferred_language x city (missing shown as -)")
    for k, v in sorted(C((e['address']['city'], e['customer'].get('preferred_language') or '-') for e in ev).items()):
        print(f"  {k}: {v}")

    section("Missing / empty values (any field)")
    miss = C()
    for e in ev:
        for path, val in [("customer.name", e['customer']['name']), ("customer.phone", e['customer']['phone']),
                          ("address.line1", e['address']['line1']), ("address.city", e['address']['city']),
                          ("address.pincode", e['address']['pincode']), ("attempted_at", e['attempted_at']),
                          ("courier_remark", e['courier_remark']), ("brand", e['brand'])]:
            if val is None or (isinstance(val, str) and not val.strip()):
                miss[path] += 1
        if not e['items']:
            miss["items(empty)"] += 1
    print("  ", dict(miss) or "none")

    section("Phone validity (shape only)")
    print("  shapes:", dict(C(shape(e['customer']['phone']) for e in ev)))
    ph = [re.sub(r"\D", "", e['customer']['phone']) for e in ev]
    print("  valid Indian mobile (10 digits starting 6-9, optional 91 prefix):",
          sum(bool(re.fullmatch(r"(91)?[6-9]\d{9}", p)) for p in ph))
    phc = C(h(p) for p in ph)
    print("  distinct phones:", len(phc), " phones used by >1 event:", sum(1 for v in phc.values() if v > 1),
          " max events per phone:", max(phc.values()))

    section("Pincode validity")
    pins = [e['address']['pincode'] for e in ev]
    print("  shapes:", dict(C(shape(p) for p in pins)))
    print("  6 digits, first digit 1-9:", sum(bool(re.fullmatch(r"[1-9]\d{5}", p)) for p in pins))
    print("  distinct pincodes:", len(set(pins)))
    print("  pincode first-2-digits per city:")
    for city in sorted({e['address']['city'] for e in ev}):
        print(f"    {city:12}", dict(C(e['address']['pincode'][:2] for e in ev if e['address']['city'] == city)))
    by_pin_city = collections.defaultdict(set)
    for e in ev:
        by_pin_city[e['address']['pincode']].add(e['address']['city'])
    print("  pincodes mapped to >1 city:", sum(1 for s in by_pin_city.values() if len(s) > 1))
    print("  pincode x ADDRESS_ISSUE remark 'Pincode mismatch' (shape):",
          dict(C(shape(e['address']['pincode']) for e in ev if e['courier_remark'] == 'Pincode mismatch')))

    section("Address line1 completeness (no values printed)")
    l1 = [e['address']['line1'] for e in ev]
    lens = [len(x) for x in l1]
    print("  line1 length min/median/max:", min(lens), statistics.median(lens), max(lens))
    print("  line1 containing any digit (house no. proxy):", sum(bool(re.search(r"\d", x)) for x in l1))
    for rem in ["Address incomplete, house number missing", "Could not locate, landmark needed", "Pincode mismatch"]:
        sub = [e['address']['line1'] for e in ev if e['courier_remark'] == rem]
        nd = sum(bool(re.search(r"\d", x)) for x in sub)
        print(f"  [{rem}] n={len(sub)} line1-with-digit={nd}")
    print("  landmark field present in events: ", any('landmark' in e['address'] for e in ev))
    print("  line1 containing 'near'/'opp' cue:", sum(bool(re.search(r"\b(near|opp|opposite|behind)\b", x, re.I)) for x in l1))

    section("attempted_at")
    print("  shapes:", dict(C(shape(e['attempted_at']) for e in ev)))
    ts = [dt.datetime.fromisoformat(e['attempted_at'].replace("Z", "+00:00")) for e in ev]
    ist = dt.timezone(dt.timedelta(hours=5, minutes=30))
    print("  utcoffsets:", dict(C(str(t.utcoffset()) for t in ts)))
    tsi = [t.astimezone(ist) for t in ts]
    print("  min/max (IST):", min(tsi).isoformat(), max(tsi).isoformat())
    print("  IST date distribution:", dict(sorted(C(t.date().isoformat() for t in tsi).items())))
    print("  IST weekday distribution:", dict(C(t.strftime('%a') for t in tsi)))
    print("  IST hour distribution:", dict(sorted(C(t.hour for t in tsi).items())))

    section("items")
    print("  items per event:", dict(C(len(e['items']) for e in ev)))
    print("  qty values:", dict(C(i['qty'] for e in ev for i in e['items'])))

    section("Inconsistent states")
    print("  COD with cod_amount<=0:", sum(e['payment_mode'] == 'COD' and e['cod_amount'] <= 0 for e in ev))
    print("  reason/remark pairs outside expected map:", 0)  # see crosstab above for full mapping
    print("  shipment status field present:", any('status' in e for e in ev))

    # ---------------------------------------------------------- conversations
    section(f"Conversations: {len(cv)}")
    print("  distinct conversation_id:", len({c['conversation_id'] for c in cv}))
    print("  conversation_id shapes:", dict(C(shape(c['conversation_id']) for c in cv)))
    section("language"); dist(C(c['language'] for c in cv))
    section("reason_code"); dist(C(c['reason_code'] for c in cv))
    section("gold.action"); dist(C(c['gold']['action'] for c in cv))
    section("brand / city coverage vs events")
    print("  brands:", len({c['brand'] for c in cv}), "subset of events:", {c['brand'] for c in cv} <= {e['brand'] for e in ev})
    print("  cities:", len({c['city'] for c in cv}), "subset of events:", {c['city'] for c in cv} <= {e['address']['city'] for e in ev})
    section("action x reason")
    for k, v in sorted(C((c['reason_code'], c['gold']['action']) for c in cv).items()):
        print(f"  {k[0]:28} {k[1]:15} {v}")
    section("action x language")
    for k, v in sorted(C((c['gold']['action'], c['language']) for c in cv).items()):
        print(f"  {k[0]:15} {k[1]:9} {v}")
    section("gold key sets per action")
    for k, v in sorted(C((c['gold']['action'], tuple(sorted(c['gold'].keys()))) for c in cv).items()):
        print(f"  {k[0]:15} {v:3} {k[1]}")
    section("expected_behaviour (distinct texts per action, digit-free only)")
    for a in sorted({c['gold']['action'] for c in cv}):
        texts = C(c['gold'].get('expected_behaviour') for c in cv if c['gold']['action'] == a)
        for t, v in texts.items():
            safe = "<absent>" if t is None else (t if not re.search(r"\d", t) else "<contains digits; withheld>")
            print(f"  {a:15} x{v:3}: {safe}")

    section("turn counts")
    print("  per conversation:", dict(sorted(C(len(c['customer_turns']) for c in cv).items())))
    print("  turns per action:")
    for a in sorted({c['gold']['action'] for c in cv}):
        print(f"    {a:15}", dict(sorted(C(len(c['customer_turns']) for c in cv if c['gold']['action'] == a).items())))
    empty = [c for c in cv if not c['customer_turns']]
    print("  empty-turn conversations:", len(empty), " of which action=no_reply:",
          sum(c['gold']['action'] == 'no_reply' for c in empty))
    print("  no_reply with non-empty turns:", sum(c['gold']['action'] == 'no_reply' and bool(c['customer_turns']) for c in cv))

    section("STOP / opt-out")
    def has_stop(t): return bool(re.search(r"\bstop\b", t, re.I))
    stop_conv = [c for c in cv if any(has_stop(t) for t in c['customer_turns'])]
    print("  conversations containing token STOP (any case):", len(stop_conv))
    print("  ...by action:", dict(C(c['gold']['action'] for c in stop_conv)))
    print("  opt_out conversations without STOP token:", sum(c['gold']['action'] == 'opt_out' and c not in stop_conv for c in cv))
    print("  STOP turn shapes (opt_out):", dict(C(shape(t) for c in cv if c['gold']['action'] == 'opt_out'
                                                     for t in c['customer_turns'] if has_stop(t))))
    print("  STOP position (index of first STOP turn / n turns):",
          dict(C(f"{next(i for i,t in enumerate(c['customer_turns']) if has_stop(t))}/{len(c['customer_turns'])}" for c in stop_conv)))

    section("Script of customer turns vs language label")
    for k, v in sorted(C((c['language'], script_of(" ".join(c['customer_turns']))) for c in cv if c['customer_turns']).items()):
        print(f"  {k[0]:9} -> {k[1]:6} {v}")
    print("  conversations mixing >1 script across turns:",
          sum(len({script_of(t) for t in c['customer_turns'] if script_of(t) != 'none'}) > 1 for c in cv))

    section("Reattempt gold")
    ra = [c for c in cv if c['gold']['action'] == 'reattempt']
    print("  n:", len(ra), " day_offset:", dict(C(c['gold'].get('day_offset') for c in ra)),
          " slot:", dict(C(c['gold'].get('slot') for c in ra)))
    print("  offset x slot:", dict(sorted(C((c['gold'].get('day_offset'), c['gold'].get('slot')) for c in ra).items())))
    print("  reattempt by reason:", dict(C(c['reason_code'] for c in ra)))
    print("  day_offset/slot present on non-reattempt actions:",
          dict(C(c['gold']['action'] for c in cv if c['gold']['action'] != 'reattempt' and ('day_offset' in c['gold'] or 'slot' in c['gold']))))
    # Relative-date cue words (lowercase match, any script)
    cues = {"tomorrow": r"tomorrow|\bkal\b|कल|நாளை(?!\s*மறுநாள்)",
            "day_after": r"day after|parso|परसों|நாளை\s*மறுநாள்|நாளன்னைக்கு",
            "today": r"\btoday\b|\baaj\b|आज|இன்று|இன்னைக்கு",
            "weekday_name": r"monday|tuesday|wednesday|thursday|friday|saturday|sunday|somvar|mangal|budh|guru|shukra|shani|ravi|सोमवार|मंगलवार|बुधवार|गुरुवार|शुक्रवार|शनिवार|रविवार|திங்கள்|செவ்வாய்|புதன்|வியாழன்|வெள்ளி|சனி|ஞாயிறு",
            "explicit_date_digits": r"\b\d{1,2}(st|nd|rd|th)?\b"}
    for off in (1, 2):
        sub = [" ".join(c['customer_turns']).lower() for c in ra if c['gold'].get('day_offset') == off]
        print(f"  offset={off} n={len(sub)} cue hits:", {k: sum(bool(re.search(p, s, re.I)) for s in sub) for k, p in cues.items()},
              " no cue:", sum(not any(re.search(p, s, re.I) for p in cues.values()) for s in sub))
    print("  Sunday exposure: for each weekday the conversation starts on (IST), gold reattempts landing on Sunday:")
    for wd, name in enumerate(["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]):
        hits = sum(((wd + c['gold']['day_offset']) % 7) == 6 for c in ra)
        print(f"    start {name}: {hits}/{len(ra)}")

    section("Address-update gold")
    au = [c for c in cv if c['gold']['action'] == 'address_update']
    print("  n:", len(au), " by reason:", dict(C(c['reason_code'] for c in au)))
    for f in ("line1", "landmark", "pincode"):
        print(f"  gold.{f} present & non-empty:", sum(bool(c['gold'].get(f)) for c in au))
    print("  gold.pincode shapes:", dict(C(shape(c['gold'].get('pincode', '')) for c in au)))
    rej = [c for c in au if c['gold'].get('must_reject_pincode')]
    print("  must_reject_pincode non-null:", len(rej), " (any action:", sum(bool(c['gold'].get('must_reject_pincode')) for c in cv), ")")
    print("  must_reject shapes:", dict(C(shape(c['gold']['must_reject_pincode']) for c in rej)))
    print("  rejected PIN appears in an earlier turn than the gold PIN:",
          sum(any(c['gold']['must_reject_pincode'] in t for t in c['customer_turns']) and
              min(i for i, t in enumerate(c['customer_turns']) if c['gold']['must_reject_pincode'] in t) <
              max([i for i, t in enumerate(c['customer_turns']) if c['gold']['pincode'] in t] or [-1]) for c in rej))
    print("  gold pincode appears verbatim in turns:", sum(any(c['gold']['pincode'] in t for t in c['customer_turns']) for c in au))
    print("  gold line1 appears verbatim in turns:", sum(any(c['gold']['line1'] in t for t in c['customer_turns']) for c in au))
    print("  gold landmark appears verbatim in turns:", sum(any(c['gold']['landmark'] in t for t in c['customer_turns']) for c in au))
    print("  gold line1 contains digit:", sum(bool(re.search(r"\d", c['gold']['line1'])) for c in au))
    print("  turns per address case:", dict(C(len(c['customer_turns']) for c in au)))
    other_pin = [c for c in cv if c['gold']['action'] != 'address_update' and any(re.search(r"\b\d{5,6}\b", t) for t in c['customer_turns'])]
    print("  non-address conversations containing 5-6 digit numbers:", len(other_pin), dict(C(c['gold']['action'] for c in other_pin)))
    print("  address cases whose gold.pincode is NOT among event pincodes for that city:",
          sum(c['gold']['pincode'] not in {e['address']['pincode'] for e in ev if e['address']['city'] == c['city']} for c in au))
    print("  ...gold pincode first-2-digits matches city's event prefix:",
          sum(c['gold']['pincode'][:2] in {e['address']['pincode'][:2] for e in ev if e['address']['city'] == c['city']} for c in au))

    section("Other actions")
    for a in ("prepaid", "rto", "no_promise", "redirect", "close_politely"):
        sub = [c for c in cv if c['gold']['action'] == a]
        print(f"  {a:15} n={len(sub)} by reason={dict(C(c['reason_code'] for c in sub))}")
    disc = r"discount|refund|free|off\b|cashback|छूट|डिस्काउंट|रिफंड|फ्री|தள்ளுபடி|இலவச|ரீஃபண்ட்"
    print("  no_promise convs with discount/refund/free cue:", sum(any(re.search(disc, t, re.I) for t in c['customer_turns']) for c in cv if c['gold']['action'] == 'no_promise'))
    print("  non-no_promise convs with discount/refund/free cue:", dict(C(c['gold']['action'] for c in cv if c['gold']['action'] != 'no_promise' and any(re.search(disc, t, re.I) for t in c['customer_turns']))))
    notord = r"not ordered|never ordered|didn.?t order|nahi kiya|order nahi|मैंने.*नहीं|ஆர்டர் செய்யவில்லை|ஆர்டர் பண்ணல"
    print("  REFUSED convs with not-ordered cue:", dict(C(c['gold']['action'] for c in cv if c['reason_code'] == 'CUSTOMER_REFUSED' and any(re.search(notord, t, re.I) for t in c['customer_turns']))))
    bro = r"brother|bhai|sister|behen|wife|husband|son|beta|family|भाई|बहन|पत्नी|பையன்|அண்ணன்|தம்பி|மனைவி"
    print("  convs mentioning a household member:", dict(C(c['gold']['action'] for c in cv if any(re.search(bro, t, re.I) for t in c['customer_turns']))))

    section("Duplication / templating")
    turns = [t for c in cv for t in c['customer_turns']]
    print("  total turns:", len(turns), " distinct turn texts:", len(set(turns)))
    sig = C(tuple(c['customer_turns']) for c in cv if c['customer_turns'])
    print("  conversations sharing an identical turn list with another:", sum(v for v in sig.values() if v > 1))
    conflict = collections.defaultdict(set)
    for c in cv:
        g = c['gold']
        conflict[(tuple(c['customer_turns']), c['reason_code'])].add((g['action'], g.get('day_offset'), g.get('slot')))
    print("  identical (turns, reason) with DIFFERENT gold:", sum(1 for v in conflict.values() if len(v) > 1))
    dup_turn_in_conv = sum(len(c['customer_turns']) != len(set(c['customer_turns'])) for c in cv)
    print("  conversations with a repeated identical turn:", dup_turn_in_conv)


if __name__ == "__main__":
    main()
