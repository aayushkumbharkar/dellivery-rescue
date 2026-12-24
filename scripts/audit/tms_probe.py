#!/usr/bin/env python3
"""Stage 0.5 live probe of the Dellivery TMS sandbox (isolated validation tenant only).

- Reads TMS_BASE_URL / TMS_API_KEY from .dev.vars; never prints the key.
- One shared pacing budget: >= 3.2 s between ANY two requests (<= ~19 req/min).
- Raw responses (may include seeded customer fields) are written ONLY to
  data/raw/tms_captures/ (gitignored). Terminal output is sanitized: JSON
  schema + whitelisted non-PII scalar values.
- Writes are never blindly retried: on 5xx/timeout the shipment is read first.

Usage: python -I scripts/audit/tms_probe.py <phase>
"""
from __future__ import annotations

import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CAP = ROOT / "data" / "raw" / "tms_captures"
CAP.mkdir(parents=True, exist_ok=True)
STATE = CAP / "_probe_state.json"
SAFE_KEYS = {"status", "type", "event", "next_page", "page", "per_page", "total", "count", "reason_code",
             "slot", "date", "mode", "payment_mode", "serviceable", "attempt_no", "error", "message", "code",
             "detail", "ok", "id", "ndr_id", "awb", "tenant_id", "at", "created_at", "attempted_at", "kind",
             "action", "state", "language", "preferred_language", "courier_remark", "brand", "city",
             "pincode", "replayed", "idempotent", "url", "note", "reason", "link", "payment_link",
             "opted_out", "opt_out", "delivered", "rto", "source", "ts", "time", "events", "brand_id"}
PII_KEYS = {"name", "phone", "line1", "landmark", "customer_name", "address"}

_env = dict(l.split("=", 1) for l in (ROOT / ".dev.vars").read_text().splitlines() if "=" in l and not l.startswith("#"))
BASE, KEY = _env["TMS_BASE_URL"].strip(), _env["TMS_API_KEY"].strip()
_last = [0.0]
LOG: list[dict] = []


def pace():
    wait = 3.2 - (time.monotonic() - _last[0])
    if wait > 0:
        time.sleep(wait)
    _last[0] = time.monotonic()


def call(method, path, body=None, idem=None, auth=True, label=""):
    pace()
    headers = {"Accept": "application/json"}
    if auth:
        headers["Authorization"] = f"Bearer {KEY}"
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if idem:
        headers["Idempotency-Key"] = idem
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    t0 = time.monotonic()
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            status, hdrs, raw = r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        status, hdrs, raw = e.code, dict(e.headers), e.read()
    except Exception as e:  # timeout / network
        status, hdrs, raw = -1, {}, repr(e).encode()
    ms = int(1000 * (time.monotonic() - t0))
    try:
        js = json.loads(raw) if raw else None
    except ValueError:
        js = {"_non_json": raw[:200].decode(errors="replace")}
    n = len(LOG)
    (CAP / f"{int(time.time())}_{n:03d}_{label or method}.json").write_text(
        json.dumps({"method": method, "path": path.replace(KEY, "<KEY>"), "req": body, "idem": idem,
                    "status": status, "headers": hdrs, "body": js}, ensure_ascii=False, indent=1), encoding="utf-8")
    interesting = {k: v for k, v in hdrs.items() if any(x in k.lower() for x in ("retry", "limit", "request-id", "idempot", "x-"))
                   and not k.lower().startswith("x-amz") and k.lower() not in ("x-cache",)}
    LOG.append({"label": label, "method": method, "path": mask_path(path), "status": status, "ms": ms})
    print(f"\n### {label} {method} {mask_path(path)} -> {status} ({ms} ms) hdrs={interesting}")
    if idem:
        print(f"    idempotency-key: {idem}")
    print("    body:", json.dumps(sanitize(js), ensure_ascii=False)[:1500])
    return status, js, hdrs


def mask_path(p):
    return p


def sanitize(o, key=None, depth=0):
    if key in PII_KEYS and not isinstance(o, (dict, list)):
        return f"<{type(o).__name__}:redacted>"
    if isinstance(o, dict):
        return {k: sanitize(v, k, depth + 1) for k, v in o.items()}
    if isinstance(o, list):
        if not o:
            return []
        out = [sanitize(o[0], key, depth + 1)]
        if len(o) > 1:
            out.append(f"...(+{len(o)-1} items)")
        return out
    if key in SAFE_KEYS or o is None or isinstance(o, (bool, int, float)):
        return o
    return f"<str:{len(str(o))}>"


def save_state(**kw):
    s = json.loads(STATE.read_text()) if STATE.exists() else {}
    s.update(kw)
    STATE.write_text(json.dumps(s, indent=1))
    return s


def state():
    return json.loads(STATE.read_text()) if STATE.exists() else {}


def items_of(js):
    if isinstance(js, list):
        return js
    if isinstance(js, dict):
        for k in ("data", "items", "results", "ndrs", "events", "ndr"):
            if isinstance(js.get(k), list):
                return js[k]
    return []


def phase_reads():
    call("GET", "/health", auth=False, label="health")
    call("GET", "/v1/ndr?status=open&page=1&per_page=50", auth=False, label="noauth")
    s, js, _ = call("GET", "/v1/ndr?status=open&page=1&per_page=50", label="open_p1")
    first = items_of(js)
    awb = first[0]["awb"] if first and "awb" in first[0] else None
    save_state(sample_awb=awb)
    call("GET", "/v1/ndr?status=closed&page=1&per_page=50", label="closed_p1")
    call("GET", f"/v1/ndr?awb={awb}", label="ndr_by_awb")
    call("GET", f"/v1/shipments/{awb}", label="shipment")
    call("GET", "/v1/shipments/DOESNOTEXIST000", label="shipment_404")
    call("GET", "/v1/ndr?awb=DOESNOTEXIST000", label="ndr_awb_404")
    call("GET", "/v1/ndr?status=open&page=1&per_page=200", label="per_page_200")
    call("GET", "/v1/ndr?status=open", label="no_paging_params")
    call("GET", "/v1/ndr?status=open&page=999&per_page=50", label="page_beyond")
    call("GET", "/v1/ndr?status=bogus&page=1&per_page=50", label="bad_status")


def phase_paginate():
    """Full open-NDR pagination following next_page; count unique AWBs/NDR ids."""
    page, pages, awbs, ndrs, total_items = 1, 0, set(), set(), 0
    nxt_types = set()
    while page is not None and pages < 60:
        s, js, _ = call("GET", f"/v1/ndr?status=open&page={page}&per_page=50", label=f"pg{page}")
        if s != 200:
            print("    non-200 during pagination; re-reading same page after pause")
            time.sleep(5)
            continue
        its = items_of(js)
        total_items += len(its)
        for it in its:
            awbs.add(it.get("awb")); ndrs.add(it.get("ndr_id"))
        nxt = js.get("next_page") if isinstance(js, dict) else None
        nxt_types.add(type(nxt).__name__)
        pages += 1
        page = nxt if (nxt is None or isinstance(nxt, int)) else int(str(nxt).split("page=")[-1].split("&")[0])
    print(f"\nPAGINATION: pages={pages} items={total_items} unique_awb={len(awbs)} unique_ndr={len(ndrs)} next_page types={nxt_types}")
    save_state(pagination={"pages": pages, "items": total_items, "unique_awb": len(awbs), "unique_ndr": len(ndrs)})


def phase_pincodes():
    for p in json.loads(sys.argv[2]):
        call("GET", f"/v1/pincodes/{p}", label="pin")


def phase_create():
    made = []
    for rc, lang in json.loads(sys.argv[2]):
        s, js, _ = call("POST", "/v1/sandbox/ndr", {"reason_code": rc, "language": lang, "customer_name": "Synthetic Test"}, label=f"create_{rc}")
        made.append({"reason": rc, "status": s, "resp": js if isinstance(js, dict) else None})
    save_state(created=(state().get("created", []) + made))


def write(awb, action, body, key, label):
    """Write with uncertain-outcome protocol: never blind-retry."""
    s, js, h = call("POST", f"/v1/shipments/{awb}/{action}", body, idem=key, label=label)
    if s == -1 or s >= 500:
        print("    uncertain outcome -> reading shipment before any retry")
        call("GET", f"/v1/shipments/{awb}", label=label + "_reconcile_read")
    return s, js


def phase_custom():
    """Run a JSON list of [method, path, body, idem, label] steps."""
    for m, p, b, k, lab in json.loads(Path(sys.argv[2]).read_text()):
        if m == "POST" and "/v1/shipments/" in p:
            awb, action = p.split("/v1/shipments/")[1].split("/", 1)
            write(awb, action, b, k, lab)
        else:
            call(m, p, b, idem=k, label=lab)


if __name__ == "__main__":
    {"reads": phase_reads, "paginate": phase_paginate, "pincodes": phase_pincodes,
     "create": phase_create, "custom": phase_custom}[sys.argv[1]]()
    print("\nSUMMARY", json.dumps(LOG))
