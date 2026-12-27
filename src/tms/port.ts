/**
 * TMS port used by the domain. The HTTP adapter (src/tms/http-client.ts) is the
 * ONLY module that calls TMS endpoints. It applies the shared per-key limiter
 * (TmsKeyGate), Bearer auth, bounded read retries and error classification.
 * FakeTms (test/support) implements the same port for domain tests.
 */
import type { ActionType } from "../shared/contracts/domain";
import type { TmsNdrEvent, TmsNdrPage, TmsPincode, TmsShipment, TmsWriteResponse } from "../shared/contracts/tms";

/** Sanitized diagnostics: never bodies, keys or customer values. */
export interface TmsDiag {
  op: string;
  attempts: number;
  status?: number | null;
  code?: string | null;
  latencyMs?: number | null;
  retryAfterSeconds?: number | null;
  rateWaitMs?: number;
}

export type ReadOutcome<T> =
  | { kind: "ok"; value: T; diag?: TmsDiag }
  | { kind: "not_found"; diag?: TmsDiag }
  /** Definite client rejection (4xx other than 404/429), e.g. UNAUTHORIZED. Not retried. */
  | { kind: "rejected"; status: number; code: string | null; diag?: TmsDiag }
  /** Still 429 after the retry budget. */
  | { kind: "rate_limited"; retryAfterSeconds: number; diag?: TmsDiag }
  /** 5xx / network / timeout after the retry budget. */
  | { kind: "error"; retryable: boolean; status: number; code: string | null; diag?: TmsDiag }
  /** 2xx whose body failed validation (a safety-critical field missing). Fails closed. */
  | { kind: "invalid_response"; diag?: TmsDiag };

export type WriteOutcome =
  | { kind: "ok"; response: TmsWriteResponse; replayed: boolean; diag?: TmsDiag }
  /** `beforeSend` refused it: no request was made. */
  | { kind: "not_sent"; code: string; diag?: TmsDiag }
  /** Definite rejection (4xx other than 429): the TMS did not apply the write. */
  | { kind: "rejected"; status: number; code: string | null; diag?: TmsDiag }
  /** 429: definitely not applied; retry after the pause with the SAME key. */
  | { kind: "rate_limited"; retryAfterSeconds: number; diag?: TmsDiag }
  /** Timeout / connection reset / 5xx / unreadable 2xx: the write MAY have been applied. */
  | { kind: "uncertain"; reason: "timeout" | "server_error" | "network" | "invalid_response"; diag?: TmsDiag };

export type WebhookOutcome =
  | { kind: "registered"; diag?: TmsDiag }
  | { kind: "refused"; reason: string }
  | { kind: "rejected"; status: number; code: string | null; diag?: TmsDiag }
  | { kind: "rate_limited"; retryAfterSeconds: number; diag?: TmsDiag }
  | { kind: "uncertain"; reason: "timeout" | "server_error" | "network"; diag?: TmsDiag };

export type NdrListStatus = "open" | "closed";

export interface NdrLookup {
  ndr: TmsNdrEvent;
  status: NdrListStatus | null;
}

/**
 * Asked after any wait for a rate slot, immediately before the request leaves: a code stops it.
 * Every implementation of `write` must honour it.
 */
export type BeforeSend = () => Promise<string | null>;

export interface TmsPort {
  getShipment(awb: string): Promise<ReadOutcome<TmsShipment>>;
  getPincode(pincode: string): Promise<ReadOutcome<TmsPincode>>;
  write(actionType: ActionType, awb: string, body: Record<string, unknown>, idempotencyKey: string, beforeSend?: BeforeSend): Promise<WriteOutcome>;
}

/** Full adapter surface (polling, lookup, webhooks, sandbox). */
export interface TmsClient extends TmsPort {
  listNdr(status: NdrListStatus, page: number, perPage?: number): Promise<ReadOutcome<TmsNdrPage & { invalidRecords: number }>>;
  lookupNdr(awb: string): Promise<ReadOutcome<NdrLookup | null>>;
  registerWebhook(url: string): Promise<WebhookOutcome>;
  createSandboxNdr(body: { reason_code: string; language: string; customer_name: string }): Promise<ReadOutcome<TmsNdrEvent>>;
}

/** Route segment per action (documented + verified). */
export const WRITE_ROUTE: Record<ActionType, string> = {
  reattempt: "reattempt",
  address_update: "address",
  payment_mode: "payment-mode",
  rto: "rto",
  opt_out: "opt-out",
};
