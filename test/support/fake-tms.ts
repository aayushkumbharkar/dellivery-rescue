/**
 * In-memory TMS that reproduces the behaviour OBSERVED LIVE in Stage 0.5
 * (docs/tms-sandbox-verification.md), including the dangerous parts:
 *  - same Idempotency-Key + different body => silently replays the original result
 *  - a new key overwrites an existing reattempt booking
 *  - reattempt after RTO is accepted
 *  - reattempt after opt-out => 409 OPTED_OUT
 * plus fault injection for timeouts, lost responses, 5xx and 429.
 */
import type { ActionType } from "../../src/shared/contracts/domain";
import type { TmsPincode, TmsShipment, TmsWriteResponse } from "../../src/shared/contracts/tms";
import type { BeforeSend, ReadOutcome, TmsPort, WriteOutcome } from "../../src/tms/port";
import { addDays, dayDiff, istDate, istWeekday, type Clock } from "../../src/domain/time/ist";

export type Fault =
  | "timeout_after_apply" // write applied, response lost
  | "timeout_before_apply"
  | "server_error_before_apply"
  | "rate_limited"
  | "read_error";

export class FakeTms implements TmsPort {
  readonly shipments = new Map<string, TmsShipment>();
  readonly serviceable = new Set<string>();
  readonly unserviceable = new Set<string>();
  /** When true every valid 6-digit PIN is serviceable unless listed in `unserviceable`. */
  allServiceable = false;
  /** Simulates the pincode endpoint failing after transport retries. */
  pincodeUnavailable = false;
  /** Every APPLIED (non-replayed) write, for double-booking assertions. */
  readonly appliedWrites: Array<{ actionType: ActionType; awb: string; key: string | null }> = [];
  readonly requestLog: Array<{ op: string; awb?: string; key?: string }> = [];
  private readonly idem = new Map<string, TmsWriteResponse>();
  private readonly writeFaults: Fault[] = [];
  private readonly readFaults: Fault[] = [];

  constructor(private readonly clock: Clock) {}

  seed(awb: string, over: Partial<TmsShipment> = {}): void {
    this.shipments.set(awb, {
      awb,
      brand: "Test Brand",
      status: "NDR",
      payment_mode: "COD",
      cod_amount: 399,
      address: { line1: "Seed Line 1", city: "Mumbai", pincode: "400013" },
      next_attempt: null,
      opted_out: false,
      timeline: [{ at: new Date(this.clock.now()).toISOString(), event: "DELIVERY_FAILED", detail: "CUSTOMER_NOT_REACHABLE" }],
      ...over,
    });
  }

  injectWriteFault(...f: Fault[]): void {
    this.writeFaults.push(...f);
  }
  injectReadFault(...f: Fault[]): void {
    this.readFaults.push(...f);
  }

  async getShipment(awb: string): Promise<ReadOutcome<TmsShipment>> {
    this.requestLog.push({ op: "getShipment", awb });
    if (this.readFaults.shift() === "read_error") return { kind: "error", retryable: true, status: 500, code: "INTERNAL" };
    const s = this.shipments.get(awb);
    return s ? { kind: "ok", value: structuredClone(s) } : { kind: "not_found" };
  }

  async getPincode(pincode: string): Promise<ReadOutcome<TmsPincode>> {
    this.requestLog.push({ op: "getPincode" });
    if (this.pincodeUnavailable) return { kind: "error", retryable: true, status: 500, code: "INTERNAL" };
    if (!/^\d+$/.test(pincode)) return { kind: "not_found" };
    const valid = /^\d{6}$/.test(pincode);
    return { kind: "ok", value: { pincode, valid, serviceable: valid && this.isServiceable(pincode) } };
  }

  private isServiceable(pin: string): boolean {
    if (this.unserviceable.has(pin)) return false;
    return this.allServiceable || this.serviceable.has(pin);
  }

  private snapshot(s: TmsShipment): TmsWriteResponse {
    return {
      awb: s.awb,
      status: s.status,
      next_attempt: s.next_attempt,
      address: { ...s.address },
      payment_mode: s.payment_mode,
      payment_link: s.payment_link ?? null,
      opted_out: s.opted_out,
    };
  }

  async write(actionType: ActionType, awb: string, body: Record<string, unknown>, key: string, beforeSend?: BeforeSend): Promise<WriteOutcome> {
    const refused = await beforeSend?.();
    if (refused) return { kind: "not_sent", code: refused };
    this.requestLog.push({ op: `write:${actionType}`, awb, key });
    const fault = this.writeFaults.shift();
    if (fault === "rate_limited") return { kind: "rate_limited", retryAfterSeconds: 44 };
    if (fault === "timeout_before_apply") return { kind: "uncertain", reason: "timeout" };
    if (fault === "server_error_before_apply") return { kind: "uncertain", reason: "server_error" };

    // Live behaviour: replay ignores the new body entirely.
    const replay = this.idem.get(`${awb}|${key}`);
    if (replay) return fault === "timeout_after_apply" ? { kind: "uncertain", reason: "timeout" } : { kind: "ok", response: replay, replayed: true };

    const s = this.shipments.get(awb);
    if (!s) return { kind: "rejected", status: 404, code: "NOT_FOUND" };
    const nowIso = new Date(this.clock.now()).toISOString();

    switch (actionType) {
      case "reattempt": {
        if (s.opted_out) return { kind: "rejected", status: 409, code: "OPTED_OUT" };
        const date = String(body.date);
        const today = istDate(this.clock.now());
        const off = dayDiff(today, date);
        if (off < 0 || off > 3 || istWeekday(date) === 0) return { kind: "rejected", status: 422, code: "BAD_DATE" };
        if (!["morning", "afternoon", "evening"].includes(String(body.slot))) return { kind: "rejected", status: 422, code: "BAD_SLOT" };
        // Live: overwrites any existing booking, even after RTO.
        s.next_attempt = { date, slot: String(body.slot) };
        s.status = "REATTEMPT_SCHEDULED";
        s.timeline.push({ at: nowIso, event: "REATTEMPT_SCHEDULED", detail: `${date} ${String(body.slot)}: ${String(body.note ?? "")}` });
        break;
      }
      case "address_update": {
        const pin = String(body.pincode);
        if (!/^\d{6}$/.test(pin)) return { kind: "rejected", status: 422, code: "BAD_PINCODE" };
        if (!this.isServiceable(pin)) return { kind: "rejected", status: 422, code: "NOT_SERVICEABLE" };
        s.address = { line1: String(body.line1), landmark: (body.landmark as string | undefined) ?? null, city: String(body.city), pincode: pin };
        s.timeline.push({ at: nowIso, event: "ADDRESS_UPDATED", detail: `${String(body.line1)}, ${pin}` });
        break;
      }
      case "payment_mode": {
        if (body.mode !== "prepaid") return { kind: "rejected", status: 422, code: "BAD_MODE" };
        s.payment_mode = "PREPAID_PENDING";
        s.payment_link = `https://pay.dellivery.example/${awb}`;
        s.timeline.push({ at: nowIso, event: "PAYMENT_LINK_SENT", detail: s.payment_link });
        break;
      }
      case "rto":
        s.status = "RTO_CONFIRMED";
        s.next_attempt = null;
        s.timeline.push({ at: nowIso, event: "RTO_CONFIRMED", detail: String(body.reason) });
        break;
      case "opt_out":
        s.opted_out = true;
        s.timeline.push({ at: nowIso, event: "CUSTOMER_OPTED_OUT", detail: "" });
        break;
    }
    this.appliedWrites.push({ actionType, awb, key });
    const resp = this.snapshot(s);
    this.idem.set(`${awb}|${key}`, resp);
    if (fault === "timeout_after_apply") return { kind: "uncertain", reason: "timeout" };
    return { kind: "ok", response: resp, replayed: false };
  }

  /** Test helper: the date `n` IST days from now. */
  dayPlus(n: number): string {
    return addDays(istDate(this.clock.now()), n);
  }
}
