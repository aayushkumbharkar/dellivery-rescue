/**
 * The demo tenant's simulated TMS: one Durable Object per demo AWB, holding ONE synthetic shipment.
 *
 * It answers the same HTTP surface as the real TMS (NDR lookup, shipment read, pincode check, writes with an
 * Idempotency-Key), so demo cases run through the unchanged client, guards, ledger and verification read.
 * It makes no network request: a demo credential can never reach a real TMS (see client-factory.ts).
 */
import { DurableObject } from "cloudflare:workers";
import { dayDiff, istDate, istWeekday } from "../../domain/time/ist";
import type { TmsNdrEvent } from "../../shared/contracts/tms";
import type { AppEnv } from "../env";

/** Not a secret: it opens nothing but the simulator, and only the demo tenant may hold it. */
export const DEMO_TMS_KEY = "demo_simulated_tms";
export const DEMO_AWB_RE = /^DEMO\d{8}$/;

interface Simulated {
  ndr: TmsNdrEvent;
  ndrStatus: "open" | "closed";
  shipment: {
    awb: string;
    brand: string;
    status: string;
    payment_mode: string;
    cod_amount: number;
    address: { line1: string; city: string; pincode: string; landmark?: string | null };
    next_attempt: { date: string; slot: string } | null;
    payment_link?: string | null;
    opted_out: boolean;
    timeline: { at: string; event: string; detail: string }[];
  };
  replies: Record<string, unknown>;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const fail = (status: number, code: string) => json(status, { error: { code, message: code } });

export class DemoTms extends DurableObject<AppEnv> {
  /** Creates the shipment once; a second call never resets it. */
  async seed(ndr: TmsNdrEvent): Promise<void> {
    if (await this.ctx.storage.get("s")) return;
    const s: Simulated = {
      ndr,
      ndrStatus: "open",
      shipment: {
        awb: ndr.awb,
        brand: ndr.brand,
        status: "NDR",
        payment_mode: ndr.payment_mode,
        cod_amount: ndr.cod_amount,
        address: { line1: ndr.address.line1, city: ndr.address.city, pincode: ndr.address.pincode },
        next_attempt: null,
        opted_out: false,
        timeline: [{ at: ndr.attempted_at, event: "DELIVERY_FAILED", detail: ndr.reason_code }],
      },
      replies: {},
    };
    await this.ctx.storage.put("s", s);
  }

  override async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const s = await this.ctx.storage.get<Simulated>("s");
    if (url.pathname === "/v1/ndr") {
      return json(200, { data: s ? [{ ...s.ndr, status: s.ndrStatus }] : [], page: 1, per_page: 50, total: s ? 1 : 0, next_page: null });
    }
    if (!s) return fail(404, "NOT_FOUND");
    if (req.method === "GET") return json(200, s.shipment);
    return this.write(s, url.pathname.split("/")[4] ?? "", req.headers.get("idempotency-key") ?? "", (await req.json()) as Record<string, unknown>);
  }

  private async write(s: Simulated, op: string, key: string, body: Record<string, unknown>): Promise<Response> {
    const before = s.replies[key];
    if (before) return json(200, before, { "idempotent-replay": "true" });
    const sh = s.shipment;
    const now = Date.now();
    const log = (event: string, detail: string) => sh.timeline.push({ at: new Date(now).toISOString(), event, detail });
    if (op === "reattempt") {
      if (sh.opted_out) return fail(409, "OPTED_OUT");
      const date = String(body.date);
      const off = dayDiff(istDate(now), date);
      if (!(off >= 0 && off <= 3) || istWeekday(date) === 0) return fail(422, "BAD_DATE");
      sh.next_attempt = { date, slot: String(body.slot) };
      sh.status = "REATTEMPT_SCHEDULED";
      s.ndrStatus = "closed";
      log("REATTEMPT_SCHEDULED", `${date} ${String(body.slot)}`);
    } else if (op === "address") {
      if (!serviceable(String(body.pincode))) return fail(422, "NOT_SERVICEABLE");
      sh.address = { line1: String(body.line1), landmark: (body.landmark as string | undefined) ?? null, city: String(body.city), pincode: String(body.pincode) };
      log("ADDRESS_UPDATED", String(body.pincode));
    } else if (op === "payment-mode") {
      sh.payment_mode = "PREPAID_PENDING";
      sh.payment_link = `https://pay.dellivery.example/${sh.awb}`; // .example never resolves
      log("PAYMENT_LINK_SENT", sh.payment_link);
    } else if (op === "rto") {
      sh.status = "RTO_CONFIRMED";
      sh.next_attempt = null;
      s.ndrStatus = "closed";
      log("RTO_CONFIRMED", String(body.reason));
    } else if (op === "opt-out") {
      sh.opted_out = true;
      log("CUSTOMER_OPTED_OUT", "");
    } else return fail(404, "NOT_FOUND");
    const { timeline: _timeline, ...reply } = { payment_link: null, ...sh };
    s.replies[key] = reply;
    await this.ctx.storage.put("s", s);
    return json(200, reply);
  }
}

const serviceable = (pin: string) => /^[1-9]\d{5}$/.test(pin);

/** The `fetch` a demo client uses. Everything but a demo AWB or a pincode check is refused here. */
export function demoTmsFetch(env: AppEnv): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    const [, , resource, id] = url.pathname.split("/");
    if (resource === "pincodes") return json(200, { pincode: id, valid: /^\d{6}$/.test(id ?? ""), serviceable: serviceable(id ?? "") });
    const awb = resource === "ndr" ? url.searchParams.get("awb") : resource === "shipments" ? decodeURIComponent(id ?? "") : null;
    if (!env.DEMO_TMS || !awb || !DEMO_AWB_RE.test(awb)) return fail(404, "NOT_FOUND");
    return demoShipment(env.DEMO_TMS, awb).fetch(new Request(`https://demo-tms.invalid${url.pathname}${url.search}`, { method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body ?? null }));
  };
}

export const demoShipment = (ns: DurableObjectNamespace<DemoTms>, awb: string) => ns.get(ns.idFromName(`demo:${awb}`));
