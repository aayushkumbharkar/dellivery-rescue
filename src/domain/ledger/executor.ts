/**
 * Verified, serialized shipment writes (the uncertain-write protocol).
 *
 *   validate payload
 *   -> CLAIM: create the ledger row (atomic; the store's uniqueness rules serialize
 *      writers across isolates, duplicate messages, conversations and the poller)
 *   -> fresh read -> guards (own claim excluded) -> cancelled if denied
 *   -> write with the SAME key on every attempt
 *   -> uncertain result: mark `unknown`, READ before any retry; effect present ->
 *      verified; definitely absent -> retry the exact payload + key; read failed ->
 *      needs_human_review
 *   -> verify the effect on a fresh read -> verified | failed | needs_human_review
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
} from "../../shared/contracts/tms";
import type { TmsPort, WriteOutcome } from "../../tms/port";
import { evaluateWriteGuards, type Initiator } from "../policy/action-guards";
import { validateReattempt } from "../policy/reattempt";
import type { Clock } from "../time/ist";
import { deriveIdempotencyKey, IdempotencyConflictError, payloadHash } from "./idempotency";
import { LedgerConstraintError, type ActionLedger, type ActionRecord, type AttemptMeta, type VerificationEvidence } from "./ledger";

export const MAX_WRITE_ATTEMPTS = 3;
/** Claim lease. Refreshed before every network attempt. */
export const ACTION_LEASE_MS = 120_000;
/** A 429 on a write is retried inline (same key) only if the pause is at most this long. */
export const MAX_INLINE_RETRY_AFTER_S = 60;

export interface ExecuteRequest {
  tenantId: string;
  shipmentId: string;
  awb: string;
  caseId: string | null;
  actionType: ActionType;
  payload: Record<string, unknown>;
  createdBy: Initiator;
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

const FIELDS: Record<ActionType, string[]> = {
  reattempt: ["status", "next_attempt.date", "next_attempt.slot"],
  address_update: ["address.line1", "address.landmark", "address.city", "address.pincode"],
  payment_mode: ["payment_mode", "payment_link"],
  rto: ["status"],
  opt_out: ["opted_out"],
};

/** Field names (never values) whose observed state does not match the requested effect. */
export function mismatchedFields(actionType: ActionType, body: Record<string, unknown>, s: ShipmentView): string[] {
  const bad: string[] = [];
  const chk = (name: string, ok: boolean) => {
    if (!ok) bad.push(name);
  };
  switch (actionType) {
    case "reattempt":
      chk("status", s.status === "REATTEMPT_SCHEDULED");
      chk("next_attempt.date", s.next_attempt?.date === body.date);
      chk("next_attempt.slot", s.next_attempt?.slot === body.slot);
      break;
    case "address_update":
      chk("address.line1", s.address.line1 === body.line1);
      chk("address.landmark", (s.address.landmark ?? null) === (body.landmark ?? null));
      chk("address.city", s.address.city === body.city);
      chk("address.pincode", s.address.pincode === body.pincode);
      break;
    case "payment_mode":
      chk("payment_mode", s.payment_mode === "PREPAID_PENDING");
      chk("payment_link", typeof s.payment_link === "string" && s.payment_link.length > 0);
      break;
    case "rto":
      chk("status", s.status === "RTO_CONFIRMED");
      break;
    case "opt_out":
      chk("opted_out", s.opted_out === true);
      break;
  }
  return bad;
}

export function effectPresent(actionType: ActionType, body: Record<string, unknown>, s: ShipmentView): boolean {
  return mismatchedFields(actionType, body, s).length === 0;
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

const CONSTRAINT_TO_CODE: Record<string, string> = {
  ACTIVE_REATTEMPT_EXISTS: "REATTEMPT_ALREADY_ACTIVE",
  ACTION_IN_FLIGHT: "ACTION_IN_FLIGHT",
  DUPLICATE_VERSION: "ACTION_IN_FLIGHT",
  OPT_OUT_EXISTS: "ALREADY_OPTED_OUT",
  RTO_TERMINAL: "RTO_TERMINAL",
  OPTED_OUT: "OPTED_OUT",
};

export class ActionExecutor {
  constructor(
    private readonly tms: TmsPort,
    private readonly ledger: ActionLedger,
    private readonly clock: Clock,
  ) {}

  private async freshRead(awb: string): Promise<TmsShipment | null> {
    // The transport retries reads within its own budget; the executor reads once.
    const r = await this.tms.getShipment(awb);
    return r.kind === "ok" ? r.value : null;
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

    // CLAIM first. Losing the race is a clean, local refusal: no TMS call is made.
    const actionVersion = await this.ledger.nextVersion(req.tenantId, req.shipmentId, actionType);
    const key = await deriveIdempotencyKey({ tenantId: req.tenantId, shipmentId: req.shipmentId, actionType, actionVersion });
    const hash = await payloadHash(actionType, req.awb, body);
    let action: ActionRecord;
    try {
      const now = this.clock.now();
      action = await this.ledger.create({ ...req, idempotencyKey: key, payloadHash: hash, actionVersion, payload: body, leaseUntil: now + ACTION_LEASE_MS, now });
    } catch (e) {
      if (e instanceof LedgerConstraintError) {
        const code = CONSTRAINT_TO_CODE[e.code] ?? e.code;
        return { outcome: code === "ALREADY_OPTED_OUT" ? "noop" : "blocked", actionType, code };
      }
      if (e instanceof IdempotencyConflictError) return { outcome: "blocked", actionType, code: e.code };
      throw e;
    }

    const current = await this.freshRead(req.awb);
    if (!current) return this.finish(action, "deferred", { code: "TMS_READ_UNAVAILABLE" });
    const guard = evaluateWriteGuards({
      actionType,
      initiator: req.createdBy,
      snapshot: toSnapshot(current, this.clock.now()),
      local: await this.ledger.localState(req.tenantId, req.shipmentId, action.id),
      now: this.clock.now(),
    });
    if (!guard.allowed) {
      await this.ledger.update(action.id, { status: "cancelled", lastErrorCode: guard.code, leaseUntil: null, now: this.clock.now() });
      return { outcome: guard.disposition === "noop" ? "noop" : "blocked", actionType, code: guard.code, actionId: action.id };
    }
    return this.runWriteLoop(action, body, 0, false);
  }

  /**
   * Recover an action whose claim lease expired (the worker died mid-flight).
   * Never resends blindly: the effect is read first.
   */
  async recover(actionId: string): Promise<ExecuteResult> {
    const existing = await this.ledger.get(actionId);
    if (!existing) throw new Error("unknown action");
    // Atomic takeover: only one worker may reconcile a stale claim.
    const action = await this.ledger.claimStale(actionId, this.clock.now(), this.clock.now() + ACTION_LEASE_MS);
    if (!action) return { outcome: "deferred", actionType: existing.actionType, actionId, code: "RECOVERY_NOT_CLAIMED" };
    const body = action.payload;
    const observed = await this.freshRead(action.awb);
    if (!observed) return this.finish(action, "needs_human_review", { code: "RECOVERY_READ_UNAVAILABLE", reviewReason: "Stale claim; TMS state could not be read" });
    if (effectPresent(action.actionType, body, observed)) {
      return this.finish(action, "verified", { reconciled: true, evidence: this.evidence(action.actionType, body, observed, "fresh_read") });
    }
    // An RTO that landed since is terminal (the TMS would accept the write). The read shows our effect is absent.
    if (action.actionType !== "opt_out" && (observed.status === "RTO_CONFIRMED" || (await this.ledger.localState(action.tenantId, action.shipmentId, action.id)).verifiedRto)) {
      return this.finish(action, "failed", { code: "RTO_TERMINAL" });
    }
    if (action.attempts >= MAX_WRITE_ATTEMPTS) {
      return this.finish(action, "needs_human_review", { code: "WRITE_RETRIES_EXHAUSTED", reviewReason: "Retry budget exhausted during recovery" });
    }
    return this.runWriteLoop(action, body, action.attempts, false);
  }

  private evidence(actionType: ActionType, body: Record<string, unknown>, s: ShipmentView, source: VerificationEvidence["source"]): VerificationEvidence {
    const mismatched = mismatchedFields(actionType, body, s);
    return { verified: mismatched.length === 0, checkedFields: FIELDS[actionType], mismatchedFields: mismatched, observedStatus: s.status ?? null, source, at: this.clock.now() };
  }

  private async finish(
    action: ActionRecord,
    outcome: ExecuteOutcome,
    extra: { code?: string; reconciled?: boolean; paymentLink?: string | null; retryAfterSeconds?: number; evidence?: VerificationEvidence; reviewReason?: string } = {},
  ): Promise<ExecuteResult> {
    const status =
      outcome === "verified" ? "verified" : outcome === "failed" ? "failed" : outcome === "deferred" ? "cancelled" : "needs_human_review";
    await this.ledger.update(action.id, {
      status,
      lastErrorCode: extra.code ?? null,
      leaseUntil: null,
      verification: extra.evidence ?? null,
      reviewReason: status === "needs_human_review" ? (extra.reviewReason ?? extra.code ?? null) : null,
      now: this.clock.now(),
    });
    const res: ExecuteResult = { outcome, actionType: action.actionType, actionId: action.id };
    if (extra.code) res.code = extra.code;
    if (extra.reconciled !== undefined) res.reconciled = extra.reconciled;
    if (extra.paymentLink !== undefined) res.paymentLink = extra.paymentLink;
    if (extra.retryAfterSeconds !== undefined) res.retryAfterSeconds = extra.retryAfterSeconds;
    return res;
  }

  private attemptMeta(n: number, w: WriteOutcome): AttemptMeta {
    const base = { n, at: this.clock.now(), status: w.diag?.status ?? null, code: w.diag?.code ?? null, latencyMs: w.diag?.latencyMs ?? null };
    switch (w.kind) {
      case "ok":
        return { ...base, outcome: "ok", replayed: w.replayed };
      case "rejected":
        return { ...base, outcome: "rejected", status: w.status, code: w.code };
      case "rate_limited":
        return { ...base, outcome: "rate_limited" };
      case "uncertain":
        return { ...base, outcome: "uncertain", code: w.reason };
    }
  }

  private async runWriteLoop(action: ActionRecord, body: Record<string, unknown>, startAttempts: number, reconciledIn: boolean): Promise<ExecuteResult> {
    const { actionType } = action;
    const link = (v: ShipmentView) => (actionType === "payment_mode" ? (v.payment_link ?? null) : undefined);
    let attempts = startAttempts;
    let reconciled = reconciledIn;
    while (attempts < MAX_WRITE_ATTEMPTS) {
      attempts++;
      await this.ledger.update(action.id, { status: "in_flight", attempts, leaseUntil: this.clock.now() + ACTION_LEASE_MS, now: this.clock.now() });
      const w = await this.tms.write(actionType, action.awb, body, action.idempotencyKey);
      await this.ledger.update(action.id, { appendAttempt: this.attemptMeta(attempts, w), now: this.clock.now() });

      if (w.kind === "rejected") return this.finish(action, "failed", { code: w.code ?? `HTTP_${w.status}` });
      if (w.kind === "rate_limited") {
        // Definitely not applied. The transport already paused the key; retry the SAME key.
        if (w.retryAfterSeconds <= MAX_INLINE_RETRY_AFTER_S) continue;
        return this.finish(action, "deferred", { code: "RATE_LIMITED", retryAfterSeconds: w.retryAfterSeconds });
      }

      if (w.kind === "ok") {
        const observed = await this.freshRead(action.awb);
        // A fresh read is preferred; the write response is itself TMS-issued state.
        const view: ShipmentView = observed ?? w.response;
        const ev = this.evidence(actionType, body, view, observed ? "fresh_read" : "write_response");
        if (ev.verified) return this.finish(action, "verified", { reconciled, paymentLink: link(view), evidence: ev });
        return this.finish(action, "needs_human_review", { code: "VERIFICATION_MISMATCH", evidence: ev, reviewReason: `Mismatched: ${ev.mismatchedFields.join(", ")}` });
      }

      // Uncertain: never blindly retry. Read first.
      await this.ledger.update(action.id, { status: "unknown", now: this.clock.now() });
      const observed = await this.freshRead(action.awb);
      if (!observed) return this.finish(action, "needs_human_review", { code: "UNCERTAIN_WRITE_UNRESOLVED", reviewReason: "Write outcome unknown and TMS state unreadable" });
      const ev = this.evidence(actionType, body, observed, "fresh_read");
      if (ev.verified) {
        reconciled = true;
        return this.finish(action, "verified", { reconciled, paymentLink: link(observed), evidence: ev });
      }
      // Effect definitely absent: safe to retry with the SAME key and payload.
    }
    return this.finish(action, "needs_human_review", { code: "WRITE_RETRIES_EXHAUSTED", reviewReason: "Write retry budget exhausted" });
  }
}
