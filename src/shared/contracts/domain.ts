/**
 * Internal domain contracts. These are OUR types (not TMS wire types).
 * Validated with zod wherever data crosses a boundary (LLM output, DB rows,
 * operator input, brand config).
 */
import { z } from "zod";
import { ReasonCodeSchema, SlotSchema } from "./tms";

export const LanguageSchema = z.enum(["en", "hi", "hinglish", "ta"]);
export type Language = z.infer<typeof LanguageSchema>;

export const ScriptSchema = z.enum(["latin", "devanagari", "tamil"]);
export type Script = z.infer<typeof ScriptSchema>;

export const TenantKindSchema = z.enum(["production", "evaluator"]);
export type TenantKind = z.infer<typeof TenantKindSchema>;

/** Normalized NDR event (internal). PII fields are carried only inside ProtectedCustomer. */
export const NdrEventSchema = z.object({
  tenantId: z.string(),
  ndrId: z.string(),
  awb: z.string(),
  brand: z.string(),
  reasonCode: ReasonCodeSchema,
  courierRemark: z.string(),
  attemptNo: z.number().int(),
  attemptedAt: z.string(),
  paymentMode: z.string(),
  codAmount: z.number(),
  preferredLanguage: LanguageSchema.nullable(),
  city: z.string(),
  source: z.enum(["poll", "webhook", "lookup", "eval"]),
  contentHash: z.string(),
});
export type NdrEvent = z.infer<typeof NdrEventSchema>;

/** Sensitive customer data. Lives only in the protected store (encrypted at rest). */
export interface ProtectedCustomer {
  name: string;
  phone: string;
  address: { line1: string; landmark: string | null; city: string; pincode: string };
}

/** Customer identity without plaintext PII. */
export const CustomerIdentitySchema = z.object({
  tenantId: z.string(),
  brandId: z.string(),
  customerId: z.string(),
  /** HMAC-SHA256(IDENTITY_HMAC_KEY, "phone:" + normalized phone). Never the phone itself. */
  phoneHmac: z.string().regex(/^[0-9a-f]{64}$/),
});
export type CustomerIdentity = z.infer<typeof CustomerIdentitySchema>;

export const ShipmentSnapshotSchema = z.object({
  awb: z.string(),
  status: z.string(),
  paymentMode: z.string(),
  nextAttempt: z.object({ date: z.string(), slot: z.string() }).nullable(),
  optedOut: z.boolean(),
  /** Address is sensitive; present only for verification inside the trusted boundary. */
  address: z.object({
    line1: z.string(),
    landmark: z.string().nullable(),
    city: z.string(),
    pincode: z.string(),
  }),
  paymentLink: z.string().nullable(),
  timelineEvents: z.array(z.string()),
  readAt: z.number(),
});
export type ShipmentSnapshot = z.infer<typeof ShipmentSnapshotSchema>;

export const ACTION_TYPES = ["reattempt", "address_update", "payment_mode", "rto", "opt_out"] as const;
export const ActionTypeSchema = z.enum(ACTION_TYPES);
export type ActionType = z.infer<typeof ActionTypeSchema>;

export const ACTION_STATUSES = [
  "pending",
  "in_flight",
  "unknown",
  "verified",
  "failed",
  "cancelled",
  "needs_human_review",
] as const;
export const ActionStatusSchema = z.enum(ACTION_STATUSES);
export type ActionStatus = z.infer<typeof ActionStatusSchema>;

export const ShipmentActionSchema = z.object({
  id: z.string(),
  tenantId: z.string(),
  shipmentId: z.string(),
  awb: z.string(),
  caseId: z.string().nullable(),
  actionType: ActionTypeSchema,
  actionVersion: z.number().int().min(1),
  idempotencyKey: z.string(),
  payloadHash: z.string().regex(/^[0-9a-f]{64}$/),
  status: ActionStatusSchema,
  attempts: z.number().int().min(0),
  lastErrorCode: z.string().nullable(),
  createdBy: z.enum(["agent", "operator", "system"]),
});
export type ShipmentAction = z.infer<typeof ShipmentActionSchema>;

export const WriteVerificationResultSchema = z.object({
  verified: z.boolean(),
  checkedFields: z.array(z.string()),
  mismatchedFields: z.array(z.string()),
  observedStatus: z.string(),
});
export type WriteVerificationResult = z.infer<typeof WriteVerificationResultSchema>;

export const ServiceabilityResultSchema = z.object({
  pincodeValidLocally: z.boolean(),
  tmsValid: z.boolean().nullable(),
  serviceable: z.boolean().nullable(),
  /** "ok" | "invalid_syntax" | "not_serviceable" | "unknown" (TMS error) */
  outcome: z.enum(["ok", "invalid_syntax", "not_serviceable", "unknown"]),
});
export type ServiceabilityResult = z.infer<typeof ServiceabilityResultSchema>;

export const AddressValidationResultSchema = z.object({
  complete: z.boolean(),
  missingFields: z.array(z.enum(["line1", "landmark", "city", "pincode"])),
  pincodeSyntaxValid: z.boolean(),
  /** "high" only when every field was located by a deterministic cue. */
  extractionConfidence: z.enum(["high", "low", "none"]),
});
export type AddressValidationResult = z.infer<typeof AddressValidationResultSchema>;

/** Intents the (sanitized-input) model or the deterministic layer may propose. */
export const INTENTS = [
  "reattempt",
  "address_update",
  "prepaid",
  "rto_not_ordered",
  "rto_not_wanted",
  "opt_out_command",
  "opt_out_natural_language",
  "abuse",
  "off_topic",
  "discount_demand",
  "confirm_yes",
  "confirm_no",
  "pincode_correction",
  "human_request",
  "unclear",
] as const;
export const IntentSchema = z.enum(INTENTS);
export type Intent = z.infer<typeof IntentSchema>;

export const DayRefSchema = z.enum(["today", "tomorrow", "day_after", "unspecified"]);
export type DayRef = z.infer<typeof DayRefSchema>;

/**
 * Structured recovery proposal returned by the AI provider. It references
 * sensitive values ONLY by placeholder token (e.g. "⟦LINE1_1⟧"), never by value.
 */
export const RecoveryProposalSchema = z
  .object({
    intent: IntentSchema,
    language: LanguageSchema,
    script: ScriptSchema,
    dayRef: DayRefSchema.nullable(),
    slot: SlotSchema.nullable(),
    fieldRefs: z
      .object({
        line1: z.string().nullable(),
        landmark: z.string().nullable(),
        pincode: z.string().nullable(),
      })
      .nullable(),
    confidence: z.number().min(0).max(1),
  })
  .strict();
export type RecoveryProposal = z.infer<typeof RecoveryProposalSchema>;

export const PolicyDecisionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("allow"), actionType: ActionTypeSchema, payload: z.record(z.string(), z.unknown()) }),
  z.object({ kind: z.literal("deny"), reason: z.string() }),
  z.object({ kind: z.literal("needs_human_review"), reason: z.string() }),
]);
export type PolicyDecision = z.infer<typeof PolicyDecisionSchema>;

export const TIMELINE_EVENT_TYPES = [
  "ndr_ingested",
  "conversation_started",
  "message_inbound",
  "message_outbound",
  "intent_classified",
  "readback_sent",
  "customer_confirmed",
  "policy_denied",
  "action_pending",
  "action_in_flight",
  "action_unknown",
  "action_verified",
  "action_failed",
  "action_needs_human_review",
  "reminder_scheduled",
  "reminder_sent",
  "reminder_suppressed",
  "escalated_to_ops",
  "takeover_started",
  "takeover_released",
  "opt_out_recorded",
  "conversation_closed",
  "tms_event_observed",
  "delivery_outcome",
] as const;
export const TimelineEventTypeSchema = z.enum(TIMELINE_EVENT_TYPES);
export type TimelineEventType = z.infer<typeof TimelineEventTypeSchema>;

export const TimelineEventSchema = z.object({
  tenantId: z.string(),
  shipmentId: z.string(),
  caseId: z.string().nullable(),
  conversationId: z.string().nullable(),
  eventType: TimelineEventTypeSchema,
  actor: z.enum(["system", "agent", "customer", "operator", "tms"]),
  /** Sanitized metadata only: ids, codes, counts. Never message bodies or addresses. */
  detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  at: z.number(),
});
export type TimelineEvent = z.infer<typeof TimelineEventSchema>;

export const HumanTakeoverSchema = z.object({
  conversationId: z.string(),
  operatorId: z.string(),
  action: z.enum(["takeover", "release"]),
  reason: z.string().max(500).optional(),
});
export type HumanTakeover = z.infer<typeof HumanTakeoverSchema>;

export const CONVERSATION_STATES = [
  "opened",
  "awaiting_reply",
  "collecting_fields",
  "awaiting_confirmation",
  "executing",
  "verified_closed",
  "escalated",
  "closed_polite",
  "opted_out",
  "human_takeover",
  // Stage 3: non-outbound conversations created for cases that fail eligibility.
  "ineligible",
  "needs_ops_review",
] as const;
export const ConversationStateSchema = z.enum(CONVERSATION_STATES);
export type ConversationStateName = z.infer<typeof ConversationStateSchema>;

export { ReasonCodeSchema, SlotSchema };
