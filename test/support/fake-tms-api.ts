/**
 * Fetch-level fake of the whole TMS surface the conversation service uses:
 *   GET  /v1/ndr?awb=            NDR lookup (+ status open|closed, as observed live)
 *   GET  /v1/shipments/:awb      shipment read
 *   GET  /v1/pincodes/:pin       serviceability
 *   POST /v1/shipments/:awb/:op  writes (Idempotency-Key)
 * Shipment state and write semantics come from FakeTms, which reproduces the live
 * sandbox behaviour (replay ignores a new body, overwrite of bookings, etc.).
 * Synthetic data only. Records which bearer key each request used (by index, never
 * the key itself in assertions output) so tests can prove credential persistence.
 */
import type { ActionType } from "../../src/shared/contracts/domain";
import type { TmsNdrEvent } from "../../src/shared/contracts/tms";
import type { Clock } from "../../src/domain/time/ist";
import { FakeTms } from "./fake-tms";

const ROUTE_TO_ACTION: Record<string, ActionType> = {
  reattempt: "reattempt",
  address: "address_update",
  "payment-mode": "payment_mode",
  rto: "rto",
  "opt-out": "opt_out",
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

export interface ApiRequestRecord {
  method: string;
  path: string;
  bearer: string;
  status: number;
  idempotencyKey: string | null;
}

export class FakeTmsApi {
  readonly tms: FakeTms;
  readonly ndrs = new Map<string, { ndr: TmsNdrEvent; status: "open" | "closed" | null }>();
  readonly requests: ApiRequestRecord[] = [];
  /** When set, only these bearer keys are accepted (others: 401). */
  validKeys: Set<string> | null = null;
  /** Lookups fail with 500 while > 0 (decremented per lookup). */
  lookupFailures = 0;

  constructor(clock: Clock) {
    this.tms = new FakeTms(clock);
    this.tms.allServiceable = true;
  }

  /** Registers an NDR and seeds its shipment (unless `shipment: false`). */
  addNdr(ndr: TmsNdrEvent, o: { status?: "open" | "closed" | null; shipment?: Partial<Parameters<FakeTms["seed"]>[1]> | false } = {}): TmsNdrEvent {
    this.ndrs.set(ndr.awb, { ndr, status: o.status === undefined ? "open" : o.status });
    if (o.shipment !== false) {
      this.tms.seed(ndr.awb, {
        brand: ndr.brand,
        payment_mode: "COD",
        cod_amount: ndr.cod_amount,
        address: { line1: ndr.address.line1, city: ndr.address.city, pincode: ndr.address.pincode },
        ...(o.shipment ?? {}),
      });
    }
    return ndr;
  }

  writes(awb?: string) {
    return this.tms.appliedWrites.filter((w) => awb === undefined || w.awb === awb);
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");
    const method = (init?.method ?? "GET").toUpperCase();
    const bearer = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
    const rec: ApiRequestRecord = { method, path: url.pathname, bearer, status: 0, idempotencyKey: headers.get("idempotency-key") };
    this.requests.push(rec);
    const done = (r: Response) => {
      rec.status = r.status;
      return r;
    };
    if (!bearer || (this.validKeys && !this.validKeys.has(bearer))) return done(json(401, { error: { code: "UNAUTHORIZED", message: "Invalid API key" } }));

    if (method === "GET" && url.pathname === "/v1/ndr") {
      const awb = url.searchParams.get("awb");
      if (awb === null) return done(json(200, { data: [], page: 1, per_page: 50, total: 0, next_page: null }));
      if (this.lookupFailures > 0) {
        this.lookupFailures--;
        return done(json(500, { error: { code: "INTERNAL", message: "x" } }));
      }
      const hit = this.ndrs.get(awb);
      const item = hit ? (hit.status === null ? { ...hit.ndr } : { ...hit.ndr, status: hit.status }) : null;
      return done(json(200, { data: item ? [item] : [], page: 1, per_page: 50, total: item ? 1 : 0, next_page: null }));
    }

    const ship = url.pathname.match(/^\/v1\/shipments\/([^/]+)$/);
    if (method === "GET" && ship) {
      const r = await this.tms.getShipment(decodeURIComponent(ship[1]!));
      if (r.kind === "ok") return done(json(200, r.value));
      if (r.kind === "not_found") return done(json(404, { error: { code: "NOT_FOUND", message: "Shipment not found" } }));
      return done(json(500, { error: { code: "INTERNAL", message: "x" } }));
    }

    const pin = url.pathname.match(/^\/v1\/pincodes\/([^/]+)$/);
    if (method === "GET" && pin) {
      const r = await this.tms.getPincode(decodeURIComponent(pin[1]!));
      if (r.kind === "ok") return done(json(200, r.value));
      if (r.kind === "not_found") return done(json(404, { error: { code: "NOT_FOUND", message: "No such route" } }));
      return done(json(500, { error: { code: "INTERNAL", message: "x" } }));
    }

    const write = url.pathname.match(/^\/v1\/shipments\/([^/]+)\/([a-z-]+)$/);
    if (method === "POST" && write) {
      const actionType = ROUTE_TO_ACTION[write[2]!];
      if (!actionType) return done(json(404, { error: { code: "NOT_FOUND", message: "No such route" } }));
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      } catch {
        return done(json(400, { error: { code: "BAD_REQUEST", message: "x" } }));
      }
      const awb = decodeURIComponent(write[1]!);
      const r = await this.tms.write(actionType, awb, body, rec.idempotencyKey ?? "");
      if (r.kind === "ok") {
        // As observed live (tms-sandbox-verification §3.5): a reattempt or RTO CLOSES the NDR;
        // address, payment-mode and opt-out leave it open.
        const hit = this.ndrs.get(awb);
        if (hit && (actionType === "reattempt" || actionType === "rto")) hit.status = "closed";
        return done(json(200, r.response, r.replayed ? { "idempotent-replay": "true" } : {}));
      }
      if (r.kind === "rejected") return done(json(r.status, { error: { code: r.code ?? "REJECTED", message: "x" } }));
      if (r.kind === "rate_limited") return done(json(429, { error: { code: "RATE_LIMITED", message: "x" } }, { "retry-after": String(r.retryAfterSeconds) }));
      return done(json(503, { error: { code: "UNAVAILABLE", message: "x" } })); // uncertain: the client must reconcile by reading
    }
    return done(json(404, { error: { code: "NOT_FOUND", message: "No such route" } }));
  };
}
