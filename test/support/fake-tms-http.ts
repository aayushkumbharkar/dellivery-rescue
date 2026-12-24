/**
 * Fetch-level fake of the TMS NDR feeds for poller/webhook tests. Behaviour
 * mirrors what was observed live (docs/tms-sandbox-verification.md):
 * per_page capped at 50, next_page null on the last page, out-of-range pages
 * return empty data, `?awb=` lookups add `status`. The data is synthetic.
 *
 * Fault injection is deterministic: scripted responses per (status, page) and
 * hooks that mutate the dataset after a page is served (NDR arriving mid-scan).
 */
import type { TmsNdrEvent } from "../../src/shared/contracts/tms";

const REASONS = ["CUSTOMER_NOT_REACHABLE", "ADDRESS_ISSUE", "FUTURE_DELIVERY_REQUESTED", "CUSTOMER_REFUSED", "COD_NOT_READY"] as const;
const LANGS = ["en", "hi", "ta", null] as const;

export function syntheticNdr(i: number, o: Partial<TmsNdrEvent> = {}): TmsNdrEvent {
  return {
    ndr_id: `ndr_syn_${String(i).padStart(5, "0")}`,
    awb: `SYN${String(i).padStart(8, "0")}`,
    brand: ["SynthKart", "TestMart", "FakeStyle"][i % 3]!,
    reason_code: REASONS[i % REASONS.length]!,
    courier_remark: `Synthetic remark ${i}`,
    attempt_no: 1,
    attempted_at: "2026-12-23T10:00:00+05:30",
    payment_mode: i % 2 ? "COD" : "PREPAID",
    cod_amount: i % 2 ? 499 : 0,
    customer: { name: `Synthetic Person ${i}`, phone: `+9198${String(10_000_000 + i).slice(-8)}`, preferred_language: LANGS[i % LANGS.length]! },
    address: { line1: `${i} Synthetic Lane`, city: "Testpur", pincode: "560001" },
    items: [{ sku: `SKU${i}`, name: "Synthetic item", qty: 1 }],
    ...o,
  };
}

export type Scripted = { status: number; body?: unknown; headers?: Record<string, string> } | "timeout" | "network";

export class FakeTmsHttp {
  open: TmsNdrEvent[];
  closed: TmsNdrEvent[];
  readonly served: { status: string; page: number; code: number }[] = [];
  /** Scripted responses consumed before normal service, keyed `${status}:${page}`. */
  readonly script = new Map<string, Scripted[]>();
  /** Called after a page is served successfully. */
  afterPage?: (status: string, page: number) => void;
  /** Lookups (`?awb=`) served. */
  readonly lookups: string[] = [];

  constructor(openCount: number, closedCount = 0) {
    this.open = Array.from({ length: openCount }, (_, i) => syntheticNdr(i + 1));
    this.closed = Array.from({ length: closedCount }, (_, i) => syntheticNdr(100_000 + i + 1));
  }

  inject(status: "open" | "closed", page: number, ...responses: Scripted[]): void {
    const k = `${status}:${page}`;
    this.script.set(k, [...(this.script.get(k) ?? []), ...responses]);
  }

  /** Move an NDR from open to closed (e.g. a reattempt was booked). */
  close(ndrId: string): void {
    const i = this.open.findIndex((n) => n.ndr_id === ndrId);
    if (i >= 0) this.closed.unshift(...this.open.splice(i, 1));
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const auth = new Headers(init?.headers).get("authorization");
    if (!auth?.startsWith("Bearer ")) return json(401, { error: { code: "UNAUTHORIZED", message: "x" } });
    if (url.pathname !== "/v1/ndr") return json(404, { error: { code: "NOT_FOUND", message: "No such route" } });
    const awb = url.searchParams.get("awb");
    if (awb !== null) {
      this.lookups.push(awb);
      const o = this.open.find((n) => n.awb === awb);
      const c = o ? undefined : this.closed.find((n) => n.awb === awb);
      const hit = o ? { ...o, status: "open" } : c ? { ...c, status: "closed" } : null;
      return json(200, { data: hit ? [hit] : [], page: 1, per_page: 50, total: hit ? 1 : 0, next_page: null });
    }
    const status = url.searchParams.get("status") ?? "open";
    const page = Number(url.searchParams.get("page") ?? "1");
    const perPage = Math.min(50, Number(url.searchParams.get("per_page") ?? "50"));
    const scripted = this.script.get(`${status}:${page}`)?.shift();
    if (scripted === "timeout") {
      this.served.push({ status, page, code: 0 });
      return new Promise<Response>((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError"))));
    }
    if (scripted === "network") {
      this.served.push({ status, page, code: -1 });
      throw new TypeError("network");
    }
    if (scripted) {
      this.served.push({ status, page, code: scripted.status });
      return json(scripted.status, scripted.body ?? { error: { code: scripted.status === 429 ? "RATE_LIMITED" : "INTERNAL", message: "x" } }, scripted.headers);
    }
    const all = status === "open" ? this.open : status === "closed" ? this.closed : [];
    const start = (page - 1) * perPage;
    const data = all.slice(start, start + perPage);
    const next = start + perPage < all.length ? page + 1 : null;
    this.served.push({ status, page, code: 200 });
    const res = json(200, { data, page, per_page: perPage, total: all.length, next_page: data.length ? next : null });
    this.afterPage?.(status, page);
    return res;
  };

  pagesServed(status: string): number[] {
    return this.served.filter((s) => s.status === status && s.code === 200).map((s) => s.page);
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}
