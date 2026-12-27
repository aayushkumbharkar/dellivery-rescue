/**
 * Action ledger port + in-memory implementation (unit tests, eval harness).
 *
 * Serialization is by ATOMIC CLAIM, not by a process-local mutex: creating the
 * ledger row is the claim, and the store's uniqueness rules decide the winner
 * across Worker isolates, duplicate messages, concurrent conversations and the
 * poller. The D1 implementation (src/worker/db/d1-action-ledger.ts) enforces the
 * same rules with the indexes/triggers in migrations/0001 + 0002:
 *  - UNIQUE(tenant_id, idempotency_key) and key -> payload_hash immutability
 *  - UNIQUE(tenant_id, shipment_id, action_type, action_version)
 *  - one active (unconsumed) reattempt per shipment
 *  - one unresolved (pending/in_flight/unknown) non-opt-out action per shipment
 *  - one opt-out per shipment
 *  - no new non-opt-out action after a verified RTO
 *  - no new customer-initiated recovery action after a verified opt-out
 */
import type { ActionStatus, ActionType, ShipmentAction } from "../../shared/contracts/domain";
import type { LocalShipmentState } from "../policy/action-guards";
import { IdempotencyConflictError } from "./idempotency";

export interface NewAction {
  tenantId: string;
  shipmentId: string;
  awb: string;
  caseId: string | null;
  actionType: ActionType;
  idempotencyKey: string;
  payloadHash: string;
  createdBy: ShipmentAction["createdBy"];
  actionVersion: number;
  /** Canonical request body. Stored encrypted in D1 (it may contain an address). */
  payload: Record<string, unknown>;
  leaseUntil: number;
  now: number;
  /** When the turn or request behind it began. What the customer wrote later may change their mind. Default: `now`. */
  requestedAt?: number;
}

/** Sanitized transport metadata for one HTTP attempt. Never bodies or values. */
export interface AttemptMeta {
  n: number;
  at: number;
  outcome: "ok" | "not_sent" | "rejected" | "rate_limited" | "uncertain";
  status?: number | null;
  code?: string | null;
  latencyMs?: number | null;
  replayed?: boolean;
}

/** Verification evidence: field NAMES only, plus the observed status. */
export interface VerificationEvidence {
  verified: boolean;
  checkedFields: string[];
  mismatchedFields: string[];
  observedStatus: string | null;
  source: "fresh_read" | "write_response";
  at: number;
}

export interface ActionRecord extends ShipmentAction {
  payload: Record<string, unknown>;
  createdAt: number;
  requestedAt: number;
  updatedAt: number;
  leaseUntil: number | null;
  consumedAt: number | null;
  attemptsMeta: AttemptMeta[];
  verification: VerificationEvidence | null;
  reviewReason: string | null;
}

export type ActionPatch = Partial<
  Pick<ActionRecord, "status" | "attempts" | "lastErrorCode" | "leaseUntil" | "verification" | "reviewReason">
> & {
  appendAttempt?: AttemptMeta;
  /** Fence: the lease the caller holds. If the row carries another one, someone took it over: CLAIM_LOST, nothing changes. */
  heldUntil?: number | null;
  now: number;
};

export const ACTIVE_REATTEMPT_STATUSES: readonly ActionStatus[] = ["pending", "in_flight", "unknown", "verified", "needs_human_review"];
export const IN_FLIGHT_STATUSES: readonly ActionStatus[] = ["pending", "in_flight", "unknown"];
export const FINAL_STATUSES: readonly ActionStatus[] = ["verified", "failed", "cancelled"];

export type LedgerConstraintCode =
  | "ACTIVE_REATTEMPT_EXISTS"
  | "ACTION_IN_FLIGHT"
  | "OPT_OUT_EXISTS"
  | "RTO_TERMINAL"
  | "OPTED_OUT"
  | "DUPLICATE_VERSION"
  | "CLAIM_LOST"
  | "ACTION_STATUS_FINAL";

export class LedgerConstraintError extends Error {
  constructor(readonly code: LedgerConstraintCode) {
    super(`Ledger constraint: ${code}`);
  }
}

export interface ActionLedger {
  /** Local state for guards; `excludeActionId` omits the caller's own claim. */
  localState(tenantId: string, shipmentId: string, excludeActionId?: string): Promise<LocalShipmentState>;
  /** Any opt-out that covers this shipment: contact, shipment, the TMS flag we last read, or a verified opt-out. */
  optedOut(tenantId: string, shipmentId: string): Promise<boolean>;
  nextVersion(tenantId: string, shipmentId: string, actionType: ActionType): Promise<number>;
  /** Throws IdempotencyConflictError if the key is bound to a different hash. */
  assertBinding(tenantId: string, key: string, payloadHash: string): Promise<void>;
  /** Atomic claim. Throws LedgerConstraintError / IdempotencyConflictError. */
  create(a: NewAction): Promise<ActionRecord>;
  update(id: string, patch: ActionPatch): Promise<ActionRecord>;
  get(id: string): Promise<ActionRecord | null>;
  /** Recovery actions a person has to settle, untouched since `before`. */
  reviewed(tenantId: string, shipmentId: string, before: number): Promise<ActionRecord[]>;
  /** Unresolved actions whose claim lease expired (worker died mid-flight). */
  findStale(now: number, limit: number): Promise<ActionRecord[]>;
  /**
   * Atomically take over an unresolved action whose lease expired: sets status
   * `unknown` and a new lease. Returns null if another worker holds a live lease
   * or the action is already resolved (conditional update; one winner).
   */
  claimStale(id: string, now: number, leaseUntil: number): Promise<ActionRecord | null>;
  /** Release the active-booking slot of verified reattempts (history is unchanged). */
  consumeReattempts(tenantId: string, shipmentId: string, at: number): Promise<number>;
}

export class InMemoryActionLedger implements ActionLedger {
  private readonly rows = new Map<string, ActionRecord>();
  private readonly keys = new Map<string, string>(); // tenant|key -> hash
  private seq = 0;

  constructor(private readonly suppressed: (tenantId: string, shipmentId: string) => boolean = () => false) {}

  /** Synchronous snapshot for tests. */
  peek(id: string): ActionRecord | undefined {
    const r = this.rows.get(id);
    return r ? structuredClone(r) : undefined;
  }

  all(): ActionRecord[] {
    return [...this.rows.values()].map((r) => structuredClone(r));
  }

  private forShipment(tenantId: string, shipmentId: string): ActionRecord[] {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId && r.shipmentId === shipmentId);
  }

  private stateSync(tenantId: string, shipmentId: string, exclude?: string): LocalShipmentState {
    const rows = this.forShipment(tenantId, shipmentId).filter((r) => r.id !== exclude);
    return {
      verifiedRto: rows.some((r) => r.actionType === "rto" && r.status === "verified"),
      verifiedOptOut: rows.some((r) => r.actionType === "opt_out" && r.status === "verified"),
      activeReattempt: rows.some((r) => r.actionType === "reattempt" && r.consumedAt === null && ACTIVE_REATTEMPT_STATUSES.includes(r.status)),
      inFlightActionId: rows.find((r) => r.actionType !== "opt_out" && IN_FLIGHT_STATUSES.includes(r.status))?.id ?? null,
    };
  }

  async localState(tenantId: string, shipmentId: string, excludeActionId?: string): Promise<LocalShipmentState> {
    return this.stateSync(tenantId, shipmentId, excludeActionId);
  }

  async optedOut(tenantId: string, shipmentId: string): Promise<boolean> {
    return this.suppressed(tenantId, shipmentId) || this.stateSync(tenantId, shipmentId).verifiedOptOut;
  }

  async nextVersion(tenantId: string, shipmentId: string, actionType: ActionType): Promise<number> {
    return Math.max(0, ...this.forShipment(tenantId, shipmentId).filter((r) => r.actionType === actionType).map((r) => r.actionVersion)) + 1;
  }

  async assertBinding(tenantId: string, key: string, hash: string): Promise<void> {
    const existing = this.keys.get(`${tenantId}|${key}`);
    if (existing !== undefined && existing !== hash) throw new IdempotencyConflictError();
  }

  /** Fully synchronous between check and insert: no interleaving is possible. */
  async create(a: NewAction): Promise<ActionRecord> {
    const bound = this.keys.get(`${a.tenantId}|${a.idempotencyKey}`);
    if (bound !== undefined && bound !== a.payloadHash) throw new IdempotencyConflictError();
    const rows = this.forShipment(a.tenantId, a.shipmentId);
    const st = this.stateSync(a.tenantId, a.shipmentId);
    if (a.actionType !== "opt_out" && st.verifiedRto) throw new LedgerConstraintError("RTO_TERMINAL");
    if (a.actionType !== "opt_out" && st.verifiedOptOut) throw new LedgerConstraintError("OPTED_OUT");
    if (bound !== undefined) throw new LedgerConstraintError("DUPLICATE_VERSION"); // same key = same logical action already claimed
    if (rows.some((r) => r.actionType === a.actionType && r.actionVersion === a.actionVersion)) throw new LedgerConstraintError("DUPLICATE_VERSION");
    if (a.actionType === "opt_out" && rows.some((r) => r.actionType === "opt_out" && ACTIVE_REATTEMPT_STATUSES.includes(r.status))) {
      throw new LedgerConstraintError("OPT_OUT_EXISTS");
    }
    if (a.actionType === "reattempt" && st.activeReattempt) throw new LedgerConstraintError("ACTIVE_REATTEMPT_EXISTS");
    if (a.actionType !== "opt_out" && st.inFlightActionId) throw new LedgerConstraintError("ACTION_IN_FLIGHT");

    const row: ActionRecord = {
      id: `act_${++this.seq}`,
      tenantId: a.tenantId,
      shipmentId: a.shipmentId,
      awb: a.awb,
      caseId: a.caseId,
      actionType: a.actionType,
      actionVersion: a.actionVersion,
      idempotencyKey: a.idempotencyKey,
      payloadHash: a.payloadHash,
      status: "pending",
      attempts: 0,
      lastErrorCode: null,
      createdBy: a.createdBy,
      payload: structuredClone(a.payload),
      createdAt: a.now,
      requestedAt: a.requestedAt ?? a.now,
      updatedAt: a.now,
      leaseUntil: a.leaseUntil,
      consumedAt: null,
      attemptsMeta: [],
      verification: null,
      reviewReason: null,
    };
    this.keys.set(`${a.tenantId}|${a.idempotencyKey}`, a.payloadHash);
    this.rows.set(row.id, row);
    return structuredClone(row);
  }

  async update(id: string, patch: ActionPatch): Promise<ActionRecord> {
    const row = this.rows.get(id);
    if (!row) throw new Error("unknown action");
    if (patch.heldUntil !== undefined && patch.heldUntil !== row.leaseUntil) throw new LedgerConstraintError("CLAIM_LOST");
    if (patch.status && patch.status !== row.status && FINAL_STATUSES.includes(row.status)) throw new LedgerConstraintError("ACTION_STATUS_FINAL");
    const { appendAttempt, now, heldUntil: _held, ...rest } = patch;
    Object.assign(row, rest, { updatedAt: now });
    if (appendAttempt) row.attemptsMeta.push(appendAttempt);
    return structuredClone(row);
  }

  async get(id: string): Promise<ActionRecord | null> {
    return this.peek(id) ?? null;
  }

  async reviewed(tenantId: string, shipmentId: string, before: number): Promise<ActionRecord[]> {
    return this.forShipment(tenantId, shipmentId)
      .filter((r) => r.status === "needs_human_review" && r.consumedAt === null && r.actionType !== "opt_out" && r.updatedAt < before)
      .map((r) => structuredClone(r));
  }

  async findStale(now: number, limit: number): Promise<ActionRecord[]> {
    return [...this.rows.values()]
      .filter((r) => IN_FLIGHT_STATUSES.includes(r.status) && r.leaseUntil !== null && r.leaseUntil < now)
      .slice(0, limit)
      .map((r) => structuredClone(r));
  }

  async claimStale(id: string, now: number, leaseUntil: number): Promise<ActionRecord | null> {
    const r = this.rows.get(id);
    if (!r || !IN_FLIGHT_STATUSES.includes(r.status) || (r.leaseUntil !== null && r.leaseUntil >= now)) return null;
    Object.assign(r, { status: "unknown" as ActionStatus, leaseUntil, updatedAt: now });
    return structuredClone(r);
  }

  async consumeReattempts(tenantId: string, shipmentId: string, at: number): Promise<number> {
    let n = 0;
    for (const r of this.forShipment(tenantId, shipmentId)) {
      if (r.actionType === "reattempt" && r.status === "verified" && r.consumedAt === null) {
        r.consumedAt = at;
        n++;
      }
    }
    return n;
  }
}
