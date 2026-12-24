/**
 * Shipment write guards. The live TMS allows a second reattempt to overwrite
 * the first and allows a reattempt after RTO (Stage 0.5), so these invariants
 * are the APPLICATION's responsibility. Evaluated against a FRESH shipment read
 * plus local ledger state, immediately before every write.
 */
import type { ActionType, ShipmentSnapshot } from "../../shared/contracts/domain";

export const SNAPSHOT_MAX_AGE_MS = 30_000;

export interface LocalShipmentState {
  verifiedRto: boolean;
  verifiedOptOut: boolean;
  /** A reattempt in pending/in_flight/unknown/verified/needs_human_review. */
  activeReattempt: boolean;
  /** Any action on this shipment in pending/in_flight/unknown. */
  inFlightActionId: string | null;
}

export type Initiator = "agent" | "operator" | "system";

export interface GuardInput {
  actionType: ActionType;
  /** Who asked for the action. Opt-out blocks new customer/agent/system recovery writes, not operators. */
  initiator?: Initiator;
  snapshot: ShipmentSnapshot;
  local: LocalShipmentState;
  now: number;
}

export type GuardCode =
  | "SNAPSHOT_STALE"
  | "RTO_TERMINAL"
  | "OPTED_OUT"
  | "ALREADY_OPTED_OUT"
  | "ACTION_IN_FLIGHT"
  | "REATTEMPT_ALREADY_ACTIVE"
  | "BOOKING_CHANGE_REQUIRES_HUMAN"
  | "STATUS_NOT_ACTIONABLE";

export type GuardResult =
  | { allowed: true }
  | { allowed: false; code: GuardCode; disposition: "deny" | "needs_human_review" | "retry_later" | "noop" };

const deny = (code: GuardCode, disposition: "deny" | "needs_human_review" | "retry_later" | "noop"): GuardResult => ({
  allowed: false,
  code,
  disposition,
});

export function evaluateWriteGuards({ actionType, snapshot, local, now, initiator = "agent" }: GuardInput): GuardResult {
  if (now - snapshot.readAt > SNAPSHOT_MAX_AGE_MS) return deny("SNAPSHOT_STALE", "deny");

  // Recording an opt-out is always permitted (even after RTO) and never queued behind another action.
  if (actionType === "opt_out") {
    if (snapshot.optedOut || local.verifiedOptOut) return deny("ALREADY_OPTED_OUT", "noop");
    return { allowed: true };
  }

  // RTO is terminal for every other shipment mutation (the TMS itself allows reattempt after RTO).
  if (local.verifiedRto || snapshot.status === "RTO_CONFIRMED") return deny("RTO_TERMINAL", "deny");

  // Opt-out suppresses NEW customer-facing recovery actions. It is not a cancellation:
  // operator actions, status sync and completion of running actions are unaffected.
  if ((snapshot.optedOut || local.verifiedOptOut) && initiator !== "operator") return deny("OPTED_OUT", "deny");
  if (local.inFlightActionId) return deny("ACTION_IN_FLIGHT", "retry_later");

  if (actionType === "reattempt") {
    if (local.activeReattempt) return deny("REATTEMPT_ALREADY_ACTIVE", "needs_human_review");
    // No documented replacement capability: changing an existing booking goes to a human.
    if (snapshot.nextAttempt !== null || snapshot.status === "REATTEMPT_SCHEDULED") {
      return deny("BOOKING_CHANGE_REQUIRES_HUMAN", "needs_human_review");
    }
  }

  if (snapshot.status !== "NDR") return deny("STATUS_NOT_ACTIONABLE", "needs_human_review");
  return { allowed: true };
}
