/**
 * Action ledger port + in-memory implementation (unit tests, eval harness).
 * The D1 implementation (Stage 2) must enforce the same invariants with the
 * constraints in migrations/0001_initial.sql:
 *  - UNIQUE(tenant_id, idempotency_key) and key->payload_hash immutability
 *  - at most one active reattempt per shipment
 *  - at most one pending/in_flight/unknown action per shipment
 *  - no new action after a verified RTO
 * Per-AWB serialization is provided in production by the ConversationActor /
 * per-shipment DO; here by a promise-chain mutex.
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
}

export const ACTIVE_REATTEMPT_STATUSES: readonly ActionStatus[] = ["pending", "in_flight", "unknown", "verified", "needs_human_review"];
export const IN_FLIGHT_STATUSES: readonly ActionStatus[] = ["pending", "in_flight", "unknown"];

export class LedgerConstraintError extends Error {
  constructor(readonly code: "ACTIVE_REATTEMPT_EXISTS" | "ACTION_IN_FLIGHT" | "RTO_TERMINAL" | "DUPLICATE_VERSION") {
    super(`Ledger constraint: ${code}`);
  }
}

export interface ActionLedger {
  withShipmentLock<T>(tenantId: string, shipmentId: string, fn: () => Promise<T>): Promise<T>;
  localState(tenantId: string, shipmentId: string): Promise<LocalShipmentState>;
  nextVersion(tenantId: string, shipmentId: string, actionType: ActionType): Promise<number>;
  /** Throws IdempotencyConflictError if the key is bound to a different hash. */
  assertBinding(tenantId: string, key: string, payloadHash: string): Promise<void>;
  create(a: NewAction): Promise<ShipmentAction>;
  update(id: string, patch: Partial<Pick<ShipmentAction, "status" | "attempts" | "lastErrorCode">>): Promise<ShipmentAction>;
}

export class InMemoryActionLedger implements ActionLedger {
  private readonly rows = new Map<string, ShipmentAction>();
  private readonly keys = new Map<string, string>(); // tenant|key -> hash
  private readonly locks = new Map<string, Promise<unknown>>();
  private seq = 0;

  async withShipmentLock<T>(tenantId: string, shipmentId: string, fn: () => Promise<T>): Promise<T> {
    const k = `${tenantId}|${shipmentId}`;
    const prev = this.locks.get(k) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.locks.set(k, run.catch(() => undefined));
    return run;
  }

  get(id: string): ShipmentAction | undefined {
    const r = this.rows.get(id);
    return r ? { ...r } : undefined;
  }

  all(): ShipmentAction[] {
    return [...this.rows.values()].map((r) => ({ ...r }));
  }

  private forShipment(tenantId: string, shipmentId: string): ShipmentAction[] {
    return [...this.rows.values()].filter((r) => r.tenantId === tenantId && r.shipmentId === shipmentId);
  }

  async localState(tenantId: string, shipmentId: string): Promise<LocalShipmentState> {
    const rows = this.forShipment(tenantId, shipmentId);
    return {
      verifiedRto: rows.some((r) => r.actionType === "rto" && r.status === "verified"),
      verifiedOptOut: rows.some((r) => r.actionType === "opt_out" && r.status === "verified"),
      activeReattempt: rows.some((r) => r.actionType === "reattempt" && ACTIVE_REATTEMPT_STATUSES.includes(r.status)),
      inFlightActionId: rows.find((r) => IN_FLIGHT_STATUSES.includes(r.status))?.id ?? null,
    };
  }

  async nextVersion(tenantId: string, shipmentId: string, actionType: ActionType): Promise<number> {
    return this.forShipment(tenantId, shipmentId).filter((r) => r.actionType === actionType).length + 1;
  }

  async assertBinding(tenantId: string, key: string, hash: string): Promise<void> {
    const existing = this.keys.get(`${tenantId}|${key}`);
    if (existing !== undefined && existing !== hash) throw new IdempotencyConflictError();
  }

  async create(a: NewAction): Promise<ShipmentAction> {
    await this.assertBinding(a.tenantId, a.idempotencyKey, a.payloadHash);
    const st = await this.localState(a.tenantId, a.shipmentId);
    if (st.verifiedRto) throw new LedgerConstraintError("RTO_TERMINAL");
    // Opt-out is never queued behind another action (mirrors the D1 partial index).
    if (st.inFlightActionId && a.actionType !== "opt_out") throw new LedgerConstraintError("ACTION_IN_FLIGHT");
    if (a.actionType === "reattempt" && st.activeReattempt) throw new LedgerConstraintError("ACTIVE_REATTEMPT_EXISTS");
    if (this.forShipment(a.tenantId, a.shipmentId).some((r) => r.actionType === a.actionType && r.actionVersion === a.actionVersion)) {
      throw new LedgerConstraintError("DUPLICATE_VERSION");
    }
    const row: ShipmentAction = {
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
    };
    this.keys.set(`${a.tenantId}|${a.idempotencyKey}`, a.payloadHash);
    this.rows.set(row.id, row);
    return { ...row };
  }

  async update(id: string, patch: Partial<Pick<ShipmentAction, "status" | "attempts" | "lastErrorCode">>): Promise<ShipmentAction> {
    const row = this.rows.get(id);
    if (!row) throw new Error("unknown action");
    Object.assign(row, patch);
    return { ...row };
  }
}
