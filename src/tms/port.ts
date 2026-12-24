/**
 * TMS port used by the domain. The real HTTP adapter (Stage 2) is the ONLY
 * module that calls TMS endpoints; it implements this interface, applies the
 * shared per-key limiter, bearer auth, retries for reads and error classification.
 */
import type { ActionType } from "../shared/contracts/domain";
import type { TmsPincode, TmsShipment, TmsWriteResponse } from "../shared/contracts/tms";

export type ReadOutcome<T> =
  | { kind: "ok"; value: T }
  | { kind: "not_found" }
  | { kind: "error"; retryable: boolean; status: number; code: string | null };

export type WriteOutcome =
  | { kind: "ok"; response: TmsWriteResponse; replayed: boolean }
  /** Definite rejection (4xx other than 429): the TMS did not apply the write. */
  | { kind: "rejected"; status: number; code: string | null }
  /** 429: definitely not applied; retry after the pause. */
  | { kind: "rate_limited"; retryAfterSeconds: number }
  /** Timeout / connection reset / 5xx: the write MAY have been applied. */
  | { kind: "uncertain"; reason: "timeout" | "server_error" | "network" };

export interface TmsPort {
  getShipment(awb: string): Promise<ReadOutcome<TmsShipment>>;
  getPincode(pincode: string): Promise<ReadOutcome<TmsPincode>>;
  write(actionType: ActionType, awb: string, body: Record<string, unknown>, idempotencyKey: string): Promise<WriteOutcome>;
}

/** Route segment per action (documented + verified). */
export const WRITE_ROUTE: Record<ActionType, string> = {
  reattempt: "reattempt",
  address_update: "address",
  payment_mode: "payment-mode",
  rto: "rto",
  opt_out: "opt-out",
};
