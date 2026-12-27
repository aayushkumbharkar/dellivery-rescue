/**
 * Verified, serialized shipment writes (the uncertain-write protocol).
 *
 *   validate payload
 *   -> CLAIM: create the ledger row (atomic; the store's uniqueness rules serialize
 *      writers across isolates, duplicate messages, conversations and the poller)
 *   -> fresh read -> guards (own claim excluded) -> cancelled if denied
 *   -> opt-out checked before EVERY attempt (first, retry or recovery) and again by the transport after
 *      its wait for a rate slot, immediately before the request leaves; there the claim must still be
 *      ours and the guarded snapshot at most 30 s old, otherwise read and guard again
 *   -> write with the SAME key on every attempt
 *   -> uncertain result: mark `unknown`, READ before any retry; effect present ->
 *      verified; absent and the guards still pass -> retry the exact payload + key; read failed ->
 *      needs_human_review
 *   -> while an uncertain attempt may still land, the row is never called failed or cancelled:
 *      it stays `unknown` and recovery settles it on a fresh read once the lease ends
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
import { evaluateWriteGuards, SNAPSHOT_MAX_AGE_MS, type Initiator } from "../policy/action-guards";
import { validateReattempt } from "../policy/reattempt";
import type { Clock } from "../time/ist";
import { deriveIdempotencyKey, IdempotencyConflictError, payloadHash } from "./idempotency";
import { LedgerConstraintError, type ActionLedger, type ActionPatch, type ActionRecord, type AttemptMeta, type VerificationEvidence } from "./ledger";

export const MAX_WRITE_ATTEMPTS = 3;
/** Claim lease. Refreshed before every network attempt. */
export const ACTION_LEASE_MS = 120_000;
/** A 429 on a write is retried inline (same key) only if the pause is at most this long. */
export const MAX_INLINE_RETRY_AFTER_S = 60;
/** An unreadable shipment is asked for again after this long. */
export const RECOVERY_PAUSE_MS = 15 * 60_000;
/** How often one execution may read again because it waited too long to send. */
const MAX_REREADS = 2;

export interface ExecuteRequest {
  tenantId: string;
  shipmentId: string;
  awb: string;
  caseId: string | null;
  actionType: ActionType;
  payload: Record<string, unknown>;
  createdBy: Initiator;
  /** See NewAction.requestedAt. */
  requestedAt?: number;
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
  /** An attempt was submitted and may still land; recovery settles it. */
  unresolved?: true;
}

/** The shipment timeline event for a result. */
export function outcomeEvent(r: ExecuteResult): "action_verified" | "action_needs_human_review" | "action_failed" | "action_unknown" | "policy_denied" {
  if (r.outcome === "verified") return "action_verified";
  if (r.outcome === "needs_human_review") return "action_needs_human_review";
  if (r.outcome === "failed") return "action_failed";
  return r.unresolved ? "action_unknown" : "policy_denied";
}

/** Why a write may not be made now. `human`: a person has to decide. */
interface Denial {
  code: string;
  human: boolean;
  noop: boolean;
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
    /** The caller's own reason to stop a recovery write (a takeover, a chat that moved on), asked at the moment of sending. */
    private readonly refuseWrite: () => Promise<string | null> = async () => null,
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

    return this.owned(action, async () => {
      const current = await this.freshRead(req.awb);
      if (!current) return this.finish(action, "deferred", { code: "TMS_READ_UNAVAILABLE" });
      const denied = await this.denial(action, body, current);
      if (denied) return this.finish(action, "blocked", { code: denied.code, noop: denied.noop });
      return this.runWriteLoop(action, body, false);
    });
  }

  /**
   * Recover an action whose claim lease expired (the worker died mid-flight, or left an uncertain write).
   * Never resends blindly: the effect is read first, and a resend passes the same guards as a new write.
   * After an opt-out it only settles what had already been submitted: a landed write is recorded as
   * verified, an absent one is not sent again.
   */
  async recover(actionId: string): Promise<ExecuteResult> {
    const existing = await this.ledger.get(actionId);
    if (!existing) throw new Error("unknown action");
    // Atomic takeover: only one worker may reconcile a stale claim.
    const action = await this.ledger.claimStale(actionId, this.clock.now(), this.clock.now() + ACTION_LEASE_MS);
    if (!action) return { outcome: "deferred", actionType: existing.actionType, actionId, code: "RECOVERY_NOT_CLAIMED" };
    return this.owned(action, async () => {
      const body = action.payload;
      const read = await this.tms.getShipment(action.awb);
      if (read.kind !== "ok") return this.unreadable(action, read);
      const observed = read.value;
      if (effectPresent(action.actionType, body, observed)) {
        return this.finish(action, "verified", { reconciled: true, evidence: this.evidence(action.actionType, body, observed, "fresh_read") });
      }
      const denied = await this.denial(action, body, observed);
      if (denied) return this.settleRecovered(action, denied);
      if (action.actionType !== "opt_out" && (await this.ledger.optedOut(action.tenantId, action.shipmentId))) return this.finish(action, "blocked", { code: "OPTED_OUT" });
      if (action.attempts >= MAX_WRITE_ATTEMPTS) {
        return this.finish(action, "needs_human_review", { code: "WRITE_RETRIES_EXHAUSTED", reviewReason: "Retry budget exhausted during recovery" });
      }
      return this.runWriteLoop(action, body, true);
    });
  }

  /**
   * Recovery could not read the shipment. The TMS is down or busy: nothing is known yet, so the row stays
   * unknown and is read again later (the cron shows a row this old to a person). Refused or not found: only a
   * person can settle it.
   */
  private async unreadable(action: ActionRecord, r: Exclude<Awaited<ReturnType<TmsPort["getShipment"]>>, { kind: "ok" }>): Promise<ExecuteResult> {
    const code = "RECOVERY_READ_UNAVAILABLE";
    if (r.kind !== "rate_limited" && r.kind !== "error") return this.finish(action, "needs_human_review", { code, reviewReason: "Stale claim; TMS state could not be read" });
    const pause = Math.max(RECOVERY_PAUSE_MS, r.kind === "rate_limited" ? r.retryAfterSeconds * 1_000 : 0);
    await this.put(action, { status: "unknown", lastErrorCode: code, leaseUntil: this.clock.now() + pause });
    return { outcome: "deferred", actionType: action.actionType, actionId: action.id, code, unresolved: true };
  }

  /**
   * An operator is about to act on a shipment whose earlier write was left for a person. It is settled from a
   * fresh read first: what the TMS shows is what happened, long after the last attempt. Unreadable: left as it is.
   */
  async settleReviewed(tenantId: string, shipmentId: string): Promise<Array<{ action: ActionRecord; result: ExecuteResult }>> {
    const out: Array<{ action: ActionRecord; result: ExecuteResult }> = [];
    const rows = await this.ledger.reviewed(tenantId, shipmentId, this.clock.now() - ACTION_LEASE_MS);
    const observed = rows[0] ? await this.freshRead(rows[0].awb) : null;
    if (!observed) return out;
    for (const action of rows) {
      const present = effectPresent(action.actionType, action.payload, observed);
      const evidence = this.evidence(action.actionType, action.payload, observed, "fresh_read");
      const result = await this.owned(action, () => (present ? this.finish(action, "verified", { reconciled: true, evidence }) : this.finish(action, "failed", { code: "REVIEWED_NOT_APPLIED", evidence })));
      out.push({ action, result });
    }
    return out;
  }

  /** Recovery read our effect as absent long after the last attempt, and may not send it: that is final. */
  private settleRecovered(action: ActionRecord, d: Denial): Promise<ExecuteResult> {
    // An RTO that landed since is terminal (the TMS would accept the write).
    if (d.code === "RTO_TERMINAL") return this.finish(action, "failed", { code: d.code });
    if (d.human) return this.finish(action, "needs_human_review", { code: d.code, reviewReason: "The shipment changed before this action could be completed" });
    return this.finish(action, "blocked", { code: d.code, noop: d.noop });
  }

  /** The guards, and for a booking its date, against a shipment just read. */
  private async denial(action: ActionRecord, body: Record<string, unknown>, s: TmsShipment): Promise<Denial | null> {
    const now = this.clock.now();
    const g = evaluateWriteGuards({ actionType: action.actionType, snapshot: toSnapshot(s, now), local: await this.ledger.localState(action.tenantId, action.shipmentId, action.id), now });
    if (!g.allowed) return { code: g.code, human: g.disposition === "needs_human_review", noop: g.disposition === "noop" };
    const code = this.badDate(action, body);
    return code ? { code, human: false, noop: false } : null;
  }

  /** A date that was fine when it was confirmed may have passed since. */
  private badDate(action: ActionRecord, body: Record<string, unknown>): string | null {
    if (action.actionType !== "reattempt") return null;
    const v = validateReattempt({ date: String(body.date), slot: String(body.slot) }, this.clock.now());
    return v.ok ? null : v.code;
  }

  /** Every ledger write of a run carries the lease it holds, so a worker that was too slow changes nothing. */
  private async put(action: ActionRecord, patch: Omit<ActionPatch, "now" | "heldUntil">): Promise<void> {
    const row = await this.ledger.update(action.id, { ...patch, heldUntil: action.leaseUntil, now: this.clock.now() });
    action.leaseUntil = row.leaseUntil;
  }

  /** Runs with the claim. If another worker took it over, the answer is what the row says now. */
  private async owned(action: ActionRecord, run: () => Promise<ExecuteResult>): Promise<ExecuteResult> {
    try {
      return await run();
    } catch (e) {
      if (!(e instanceof LedgerConstraintError) || (e.code !== "CLAIM_LOST" && e.code !== "ACTION_STATUS_FINAL")) throw e;
      const { actionType, id: actionId } = action;
      const row = await this.ledger.get(actionId);
      const code = row?.lastErrorCode ? { code: row.lastErrorCode } : {};
      switch (row?.status) {
        case "verified": {
          const link = actionType === "payment_mode" ? { paymentLink: (await this.freshRead(action.awb))?.payment_link ?? null } : {};
          return { outcome: "verified", actionType, actionId, reconciled: true, ...link };
        }
        case "failed":
        case "needs_human_review":
          return { outcome: row.status, actionType, actionId, ...code };
        case "cancelled":
          return { outcome: "blocked", actionType, actionId, ...code };
        default:
          return { outcome: "deferred", actionType, actionId, code: "CLAIM_LOST", unresolved: true };
      }
    }
  }

  private evidence(actionType: ActionType, body: Record<string, unknown>, s: ShipmentView, source: VerificationEvidence["source"]): VerificationEvidence {
    const mismatched = mismatchedFields(actionType, body, s);
    return { verified: mismatched.length === 0, checkedFields: FIELDS[actionType], mismatchedFields: mismatched, observedStatus: s.status ?? null, source, at: this.clock.now() };
  }

  private async finish(
    action: ActionRecord,
    outcome: ExecuteOutcome,
    extra: { code?: string; reconciled?: boolean; paymentLink?: string | null; retryAfterSeconds?: number; evidence?: VerificationEvidence; reviewReason?: string; noop?: boolean } = {},
  ): Promise<ExecuteResult> {
    const status =
      outcome === "verified" ? "verified" : outcome === "failed" ? "failed" : outcome === "deferred" || outcome === "blocked" ? "cancelled" : "needs_human_review";
    await this.put(action, {
      status,
      lastErrorCode: extra.code ?? null,
      leaseUntil: null,
      verification: extra.evidence ?? null,
      reviewReason: status === "needs_human_review" ? (extra.reviewReason ?? extra.code ?? null) : null,
    });
    const res: ExecuteResult = { outcome: extra.noop ? "noop" : outcome, actionType: action.actionType, actionId: action.id };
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
      case "not_sent":
        return { ...base, outcome: "not_sent", code: w.code };
      case "rejected":
        return { ...base, outcome: "rejected", status: w.status, code: w.code };
      case "rate_limited":
        return { ...base, outcome: "rate_limited" };
      case "uncertain":
        return { ...base, outcome: "uncertain", code: w.reason };
    }
  }

  private async runWriteLoop(action: ActionRecord, body: Record<string, unknown>, recovering: boolean): Promise<ExecuteResult> {
    const { actionType } = action;
    const link = (v: ShipmentView) => (actionType === "payment_mode" ? (v.payment_link ?? null) : undefined);
    let attempts = recovering ? action.attempts : 0;
    /** When the shipment was last read and passed the guards. */
    let readAt = this.clock.now();
    let rereads = 0;
    /** An earlier attempt of this loop may still land although one read did not show it. */
    let mayLand = false;
    const lease = (ms = ACTION_LEASE_MS) => this.clock.now() + Math.max(ms, ACTION_LEASE_MS);
    const optedOut = async () => actionType !== "opt_out" && (await this.ledger.optedOut(action.tenantId, action.shipmentId));
    const beforeSend = async () => {
      await this.put(action, { leaseUntil: lease() }); // throws if the claim is no longer ours
      if (actionType === "opt_out") return null;
      // Asked together, so that neither answer ages while the other is waited for.
      const [out, refused] = await Promise.all([optedOut(), this.refuseWrite()]);
      if (out) return "OPTED_OUT";
      if (refused) return refused;
      return this.clock.now() - readAt > SNAPSHOT_MAX_AGE_MS || this.badDate(action, body) ? "SNAPSHOT_STALE" : null;
    };
    /** Not sent again, and not called cancelled either: recovery reads it once the lease ends. */
    const unresolved = async (code: string, pauseMs = 0, retryAfterSeconds?: number): Promise<ExecuteResult> => {
      await this.put(action, { status: "unknown", attempts, lastErrorCode: code, leaseUntil: lease(pauseMs) });
      return { outcome: "deferred", actionType, actionId: action.id, code, unresolved: true, ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }) };
    };
    const stopped = async (code: string): Promise<ExecuteResult> => {
      if (!mayLand) return this.finish(action, "blocked", { code });
      if (code === "OPTED_OUT") return unresolved(code);
      // The person who took over settles it.
      return this.finish(action, "needs_human_review", { code, reviewReason: "Stopped while an earlier attempt was still unresolved" });
    };
    // A recovered write was confirmed and nobody is waiting for the answer: it is tried again later, not dropped.
    const paused = (retryAfterSeconds: number) =>
      mayLand || recovering ? unresolved("RATE_LIMITED", retryAfterSeconds * 1_000, retryAfterSeconds) : this.finish(action, "deferred", { code: "RATE_LIMITED", retryAfterSeconds });
    /** Reads and guards again. Null: go on and send. */
    const recheck = async (): Promise<ExecuteResult | null> => {
      const s = await this.freshRead(action.awb);
      if (!s) {
        // Nobody waits for an answer: recovery reads it again later.
        if (recovering || (mayLand && actionType === "opt_out")) return unresolved("UNCERTAIN_WRITE_UNRESOLVED", RECOVERY_PAUSE_MS);
        return mayLand
          ? this.finish(action, "needs_human_review", { code: "UNCERTAIN_WRITE_UNRESOLVED", reviewReason: "Write outcome unknown and TMS state unreadable" })
          : this.finish(action, "deferred", { code: "TMS_READ_UNAVAILABLE" });
      }
      readAt = this.clock.now();
      if ((mayLand || recovering) && effectPresent(actionType, body, s)) {
        return this.finish(action, "verified", { reconciled: true, paymentLink: link(s), evidence: this.evidence(actionType, body, s, "fresh_read") });
      }
      const d = await this.denial(action, body, s);
      if (!d) return null;
      if (mayLand) return d.human ? this.finish(action, "needs_human_review", { code: d.code, reviewReason: "The shipment changed while an earlier attempt was still unresolved" }) : unresolved(d.code);
      return recovering ? this.settleRecovered(action, d) : this.finish(action, "blocked", { code: d.code, noop: d.noop });
    };

    while (attempts < MAX_WRITE_ATTEMPTS) {
      // Asked here too, so that a write already known to be unwanted does not wait for a rate slot.
      if (await optedOut()) return stopped("OPTED_OUT");
      attempts++;
      await this.put(action, { status: "in_flight", attempts, leaseUntil: lease() });
      const w = await this.tms.write(actionType, action.awb, body, action.idempotencyKey, beforeSend);
      await this.put(action, { appendAttempt: this.attemptMeta(attempts, w), leaseUntil: lease() });

      if (w.kind === "not_sent") {
        if (w.code !== "SNAPSHOT_STALE") return stopped(w.code);
        attempts--; // nothing was sent
        if (++rereads > MAX_REREADS) return paused(MAX_INLINE_RETRY_AFTER_S);
        const end = await recheck();
        if (end) return end;
        continue;
      }
      if (w.kind === "rejected") {
        const code = w.code ?? `HTTP_${w.status}`;
        if (!mayLand) return this.finish(action, "failed", { code });
        // This attempt was refused; the earlier one may be the reason, or may still land.
        const s = await this.freshRead(action.awb);
        if (s && effectPresent(actionType, body, s)) return this.finish(action, "verified", { reconciled: true, paymentLink: link(s), evidence: this.evidence(actionType, body, s, "fresh_read") });
        return unresolved(code);
      }
      if (w.kind === "rate_limited") {
        // Definitely not applied. After a 429 the transport paused the key: retry the SAME key. If our own
        // budget has no slot in time, asking again at once would only use up the attempts.
        if (w.diag?.code !== "RATE_BUDGET_DEFERRED" && w.retryAfterSeconds <= MAX_INLINE_RETRY_AFTER_S) continue;
        if (w.diag?.code === "RATE_BUDGET_DEFERRED") attempts--; // nothing was sent
        return paused(w.retryAfterSeconds);
      }
      if (w.kind === "ok") {
        const observed = await this.freshRead(action.awb);
        // A fresh read is preferred; the write response is itself TMS-issued state.
        const view: ShipmentView = observed ?? w.response;
        const ev = this.evidence(actionType, body, view, observed ? "fresh_read" : "write_response");
        if (ev.verified) return this.finish(action, "verified", { reconciled: false, paymentLink: link(view), evidence: ev });
        return this.finish(action, "needs_human_review", { code: "VERIFICATION_MISMATCH", evidence: ev, reviewReason: `Mismatched: ${ev.mismatchedFields.join(", ")}` });
      }

      // Uncertain: never blindly retry. Read and guard first; only then the SAME key and payload.
      mayLand = true;
      await this.put(action, { status: "unknown" });
      const end = await recheck();
      if (end) return end;
    }
    return this.finish(action, "needs_human_review", { code: "WRITE_RETRIES_EXHAUSTED", reviewReason: "Write retry budget exhausted" });
  }
}
