/**
 * Case eligibility (R1, R2, R3): the ONE gate before any automated outreach
 * (the opening message) and before any reminder. Pure and deterministic; the
 * LLM is never involved. Inputs are normalized evidence gathered by the caller:
 * a fresh NDR lookup, a fresh shipment read, local ledger state, the local
 * contact check and the suppression store.
 *
 * Order (first match wins):
 *  1. the TMS answered for another AWB              -> Ops
 *  2. unknown/empty/malformed reason code (R2)       -> Ops (quarantine)
 *  3. NDR status: closed -> ineligible; unknown or conflicting -> Ops
 *  4. fresh shipment: unreadable/missing -> Ops; RTO / opted out -> ineligible;
 *     status other than NDR or an existing booking -> Ops
 *  5. no usable contact identity (R3)                -> Ops
 *  6. suppressed (opt-out, by the tenant's scope)    -> ineligible
 *  7. brand has no enabled action                    -> Ops
 *
 * "ineligible" = nothing to do (no outreach, no Ops task needed).
 * "needs_ops_review" = a human must look; no outreach, no LLM, no writes.
 */
import type { BrandConfig } from "../../shared/contracts/brand";
import type { NormalizedReason } from "./reason";

export type EligibilityCode =
  | "AWB_MISMATCH"
  | "UNKNOWN_REASON_CODE"
  | "NDR_CLOSED"
  | "NDR_STATUS_UNKNOWN"
  | "NDR_STATUS_CONFLICT"
  | "SHIPMENT_NOT_FOUND"
  | "SHIPMENT_UNREADABLE"
  | "SHIPMENT_RTO"
  | "SHIPMENT_OPTED_OUT"
  | "SHIPMENT_STATUS_CONFLICT"
  | "NDR_SHIPMENT_CONFLICT"
  | "BOOKING_EXISTS"
  | "NO_CONTACT"
  | "OPTED_OUT"
  | "NO_ENABLED_ACTIONS";

export type ShipmentEvidence =
  | { kind: "ok"; status: string; optedOut: boolean; nextAttempt: { date: string; slot: string } | null }
  | { kind: "not_found" }
  | { kind: "unavailable" };

export interface EligibilityInput {
  awb: string;
  ndr: {
    awb: string;
    reason: NormalizedReason;
    /** Status from the fresh `GET /v1/ndr?awb=` lookup (null when the TMS gave none). */
    status: "open" | "closed" | null;
    /** Status this NDR last had on our polled feeds (null when never seen there). */
    localStatus: "open" | "closed" | null;
  };
  shipment: ShipmentEvidence;
  contact: { usable: boolean };
  suppressed: boolean;
  local: { verifiedRto: boolean; verifiedOptOut: boolean };
  brand: Pick<BrandConfig, "enabledActions">;
}

export type EligibilityDisposition = "ineligible" | "needs_ops_review";

export type EligibilityResult = { eligible: true } | { eligible: false; disposition: EligibilityDisposition; code: EligibilityCode };

const no = (disposition: EligibilityDisposition, code: EligibilityCode): EligibilityResult => ({ eligible: false, disposition, code });

export function evaluateEligibility(i: EligibilityInput): EligibilityResult {
  if (i.ndr.awb !== i.awb) return no("needs_ops_review", "AWB_MISMATCH");
  if (!i.ndr.reason.known) return no("needs_ops_review", "UNKNOWN_REASON_CODE");

  if (i.ndr.status === "closed") return no("ineligible", "NDR_CLOSED");
  if (i.ndr.status === null) {
    if (i.ndr.localStatus === "closed") return no("ineligible", "NDR_CLOSED");
    return no("needs_ops_review", "NDR_STATUS_UNKNOWN");
  }
  if (i.ndr.localStatus === "closed") return no("needs_ops_review", "NDR_STATUS_CONFLICT");

  const s = i.shipment;
  if (s.kind === "not_found") return no("needs_ops_review", "SHIPMENT_NOT_FOUND");
  if (s.kind === "unavailable") return no("needs_ops_review", "SHIPMENT_UNREADABLE");
  if (i.local.verifiedRto || s.status === "RTO_CONFIRMED") return no("ineligible", "SHIPMENT_RTO");
  if (i.local.verifiedOptOut || s.optedOut) return no("ineligible", "SHIPMENT_OPTED_OUT");
  if (s.status !== "NDR") return no("needs_ops_review", "SHIPMENT_STATUS_CONFLICT");
  if (s.nextAttempt !== null) return no("needs_ops_review", "BOOKING_EXISTS");

  if (!i.contact.usable) return no("needs_ops_review", "NO_CONTACT");
  if (i.suppressed) return no("ineligible", "OPTED_OUT");

  const a = i.brand.enabledActions;
  if (!a.reattempt && !a.address_update && !a.payment_mode && !a.rto) return no("needs_ops_review", "NO_ENABLED_ACTIONS");
  return { eligible: true };
}

/**
 * Eligibility before EVERY customer message of an in-progress conversation (Stage 3
 * hardening): the same rules as evaluateEligibility, plus an NDR <-> shipment consistency
 * check based on live sandbox behaviour (docs/tms-sandbox-verification.md §3.5):
 *  - a reattempt or RTO CLOSES the NDR (shipment REATTEMPT_SCHEDULED / RTO_CONFIRMED);
 *  - address, payment-mode and opt-out writes leave the NDR OPEN with the shipment at NDR.
 * So "closed NDR + shipment still a plain NDR", "closed NDR + no shipment" and "open NDR +
 * RTO shipment" are disagreements: Ops review, never a guess. Only a closed NDR whose
 * shipment agrees is CONFIRMED closed (NDR_CLOSED).
 *
 * An unreadable shipment is not evidence of anything: the caller must handle it as
 * transient (unknown eligibility) before calling; passing it here is a programming error.
 */
export function evaluateTurnEligibility(i: EligibilityInput): EligibilityResult {
  const s = i.shipment;
  if (s.kind === "unavailable") throw new Error("evaluateTurnEligibility: shipment unavailable is transient; handle it before evaluating");
  if (i.ndr.awb === i.awb && i.ndr.reason.known) {
    if (i.ndr.status === "closed") {
      if (s.kind === "not_found") return no("needs_ops_review", "SHIPMENT_NOT_FOUND");
      if (s.status === "NDR" && s.nextAttempt === null) return no("needs_ops_review", "NDR_SHIPMENT_CONFLICT");
    }
    if (i.ndr.status === "open" && s.kind === "ok" && s.status === "RTO_CONFIRMED") return no("needs_ops_review", "NDR_SHIPMENT_CONFLICT");
  }
  return evaluateEligibility(i);
}
