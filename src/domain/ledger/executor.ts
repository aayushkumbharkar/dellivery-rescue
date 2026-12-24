/**
 * Verified, serialized shipment writes (the uncertain-write protocol).
 *
 *   validate payload -> [per-shipment lock] -> fresh read -> guards -> ledger row
 *   (key bound to payload hash) -> write with the SAME key on every retry ->
 *   on an uncertain result, READ before retrying -> verify the effect on a
 *   fresh read -> verified | failed | needs_human_review.
 *
 * Nothing is ever reported to a customer as done unless outcome === "verified".
 * This is the only path from the domain to TmsPort.write().
 */
import type { ActionType, ShipmentSnapshot } from "../../shared/contracts/domain";
import {
  AddressRequestSchema,
  OptOutRequestSchema,
  PaymentModeRequestSchema,
  ReattemptRequestSchema,
  RtoRequestSchema,
  type TmsShipment,
  type TmsWriteResponse,
} from "../../shared/contracts/tms";
import type { TmsPort } from "../../tms/port";
import { evaluateWriteGuards } from "../policy/action-guards";
import { validateReattempt } from "../policy/reattempt";
import type { Clock } from "../time/ist";
import { deriveIdempotencyKey, payloadHash } from "./idempotency";
import { LedgerConstraintError, type ActionLedger } from "./ledger";

export const MAX_WRITE_ATTEMPTS = 3;
export const MAX_READ_ATTEMPTS = 3;

export interface ExecuteRequest {
  tenantId: string;
  shipmentId: string;
  awb: string;
  caseId: string | null;
  actionType: ActionType;
  payload: Record<string, unknown>;
  createdBy: "agent" | "operator" | "system";
}

export type ExecuteOutcome = "verified" | "noop" | "blocked" | "failed" | "deferred" | "needs_human_review";

export interface ExecuteResult {
  outcome: ExecuteOutcome;
  actionType: ActionType;
  code?: string;
  actionId?: string;
  /** True when the effect was confirmed by a read after an uncertain write. */
  reconciled?: boolean;
  /** Only ever a value returned by the TMS; never constructed locally. */
  paymentLink?: string | null;
  retryAfterSeconds?: number;
}

const BODY_SCHEMAS = {
  reattempt: ReattemptRequestSchema,
  address_update: AddressRequestSchema,
  payment_mode: PaymentModeRequestSchema,
  rto: RtoRequestSchema,
  opt_out: OptOutRequestSchema,
} as const;

type ShipmentView = Pick<TmsShipment, "status" | "next_attempt" | "address" | "payment_mode" | "opted_out"> & {
  payment_link?: string | null;
};

/** Does the observed TMS state show this action's effect? */
export function effectPresent(actionType: ActionType, body: Record<string, unknown>, s: ShipmentView): boolean {
  switch (actionType) {
    case "reattempt":
      return s.status === "REATTEMPT_SCHEDULED" && s.next_attempt?.date === body.date && s.next_attempt?.slot === body.slot;
    case "address_update":
      return (
        s.address.line1 === body.line1 &&
        s.address.city === body.city &&
        s.address.pincode === body.pincode &&
        (s.address.landmark ?? null) === (body.landmark ?? null)
      );
    case "payment_mode":
      return s.payment_mode === "PREPAID_PENDING" && typeof s.payment_link === "string" && s.payment_link.length > 0;
    case "rto":
      return s.status === "RTO_CONFIRMED";
    case "opt_out":
      return s.opted_out === true;
  }
}

export function toSnapshot(s: TmsShipment, readAt: number): ShipmentSnapshot {
  return {
    awb: s.awb,
    status: s.status,
    paymentMode: s.payment_mode,
    nextAttempt: s.next_attempt,
    optedOut: s.opted_out,
    address: { line1: s.address.line1, landmark: s.address.landmark ?? null, city: s.address.city, pincode: s.address.pincode },
    paymentLink: s.payment_link ?? null,
    timelineEvents: s.timeline.map((t) => t.event),
    readAt,
  };
}

export class ActionExecutor {
  constructor(
    private readonly tms: TmsPort,
    private readonly ledger: ActionLedger,
    private readonly clock: Clock,
  ) {}

  private async freshRead(awb: string): Promise<TmsShipment | null> {
    for (let i = 0; i < MAX_READ_ATTEMPTS; i++) {
      const r = await this.tms.getShipment(awb);
      if (r.kind === "ok") return r.value;
      if (r.kind === "not_found" || !r.retryable) return null;
    }
    return null;
  }

  async execute(req: ExecuteRequest): Promise<ExecuteResult> {
    const { actionType } = req;
    const parsed = BODY_SCHEMAS[actionType].safeParse(req.payload);
    if (!parsed.success) return { outcome: "blocked", actionType, code: "INVALID_PAYLOAD" };
    const body = parsed.data as Record<string, unknown>;
    if (actionType === "reattempt") {
      const v = validateReattempt({ date: String(body.date), slot: String(body.slot) }, this.clock.now());
      if (!v.ok) return { outcome: "blocked", actionType, code: v.code };
    }

    return this.ledger.withShipmentLock(req.tenantId, req.shipmentId, async () => {
      const current = await this.freshRead(req.awb);
      if (!current) return { outcome: "deferred", actionType, code: "TMS_READ_UNAVAILABLE" };

      const guard = evaluateWriteGuards({
        actionType,
        snapshot: toSnapshot(current, this.clock.now()),
        local: await this.ledger.localState(req.tenantId, req.shipmentId),
        now: this.clock.now(),
      });
      if (!guard.allowed) {
        return { outcome: guard.disposition === "noop" ? "noop" : "blocked", actionType, code: guard.code };
      }

      const actionVersion = await this.ledger.nextVersion(req.tenantId, req.shipmentId, actionType);
      const key = await deriveIdempotencyKey({ tenantId: req.tenantId, shipmentId: req.shipmentId, actionType, actionVersion });
      const hash = await payloadHash(actionType, req.awb, body);
      let action;
      try {
        action = await this.ledger.create({ ...req, idempotencyKey: key, payloadHash: hash, actionVersion });
      } catch (e) {
        if (e instanceof LedgerConstraintError) return { outcome: "blocked", actionType, code: e.code };
        throw e;
      }

      const done = async (outcome: ExecuteOutcome, extra: Partial<ExecuteResult> = {}): Promise<ExecuteResult> => {
        const status =
          outcome === "verified" ? "verified" : outcome === "failed" ? "failed" : outcome === "deferred" ? "cancelled" : "needs_human_review";
        await this.ledger.update(action.id, { status, lastErrorCode: extra.code ?? null });
        return { outcome, actionType, actionId: action.id, ...extra };
      };

      let attempts = 0;
      let reconciled = false;
      while (attempts < MAX_WRITE_ATTEMPTS) {
        attempts++;
        await this.ledger.update(action.id, { status: "in_flight", attempts });
        const w = await this.tms.write(actionType, req.awb, body, key);

        if (w.kind === "rejected") return done("failed", { code: w.code ?? `HTTP_${w.status}` });
        if (w.kind === "rate_limited") {
          // Definitely not applied. The caller re-enqueues; the key stays reserved for this payload.
          return done("deferred", { code: "RATE_LIMITED", retryAfterSeconds: w.retryAfterSeconds });
        }

        let observed: ShipmentView | null;
        if (w.kind === "ok") {
          observed = await this.freshRead(req.awb);
          // A fresh read is preferred; the write response is itself TMS-issued state.
          const view: ShipmentView = observed ?? (w.response satisfies TmsWriteResponse);
          if (effectPresent(actionType, body, view)) {
            return done("verified", { reconciled, paymentLink: actionType === "payment_mode" ? (view.payment_link ?? null) : undefined });
          }
          return done("needs_human_review", { code: "VERIFICATION_MISMATCH" });
        }

        // Uncertain: never blindly retry. Read first.
        await this.ledger.update(action.id, { status: "unknown" });
        observed = await this.freshRead(req.awb);
        if (!observed) return done("needs_human_review", { code: "UNCERTAIN_WRITE_UNRESOLVED" });
        if (effectPresent(actionType, body, observed)) {
          reconciled = true;
          return done("verified", { reconciled, paymentLink: actionType === "payment_mode" ? (observed.payment_link ?? null) : undefined });
        }
        // Effect absent: safe to retry with the SAME key and payload.
      }
      return done("needs_human_review", { code: "WRITE_RETRIES_EXHAUSTED" });
    });
  }
}
