/**
 * TMS wire contracts — ONLY fields observed live in Stage 0.5
 * (docs/tms-sandbox-verification.md). Unknown fields are stripped at the
 * boundary; safety-critical fields are required (parse fails closed).
 */
import { z } from "zod";

export const SLOTS = ["morning", "afternoon", "evening"] as const;
export const SlotSchema = z.enum(SLOTS);
export type Slot = z.infer<typeof SlotSchema>;

export const REASON_CODES = [
  "CUSTOMER_NOT_REACHABLE",
  "ADDRESS_ISSUE",
  "FUTURE_DELIVERY_REQUESTED",
  "CUSTOMER_REFUSED",
  "COD_NOT_READY",
] as const;
export const ReasonCodeSchema = z.enum(REASON_CODES);
export type ReasonCode = z.infer<typeof ReasonCodeSchema>;

/** Observed: "hi" | "en" | "ta" | "hinglish" (sandbox-created) | null. */
export const TmsPreferredLanguageSchema = z.string().nullable();

export const TmsAddressSchema = z.object({
  line1: z.string(),
  city: z.string(),
  pincode: z.string(),
  /** Present on shipments after an address write; null when written without landmark. */
  landmark: z.string().nullable().optional(),
});

export const TmsNdrEventSchema = z.object({
  ndr_id: z.string().min(1),
  awb: z.string().min(1),
  brand: z.string(),
  /**
   * Stage 3 (R2): any string is accepted at the wire boundary, including empty.
   * The ingestor matches it exactly against REASON_CODES and quarantines the
   * rest for Ops (domain/cases/reason.ts) instead of dropping the NDR.
   */
  reason_code: z.string(),
  courier_remark: z.string(),
  attempt_no: z.number().int(),
  attempted_at: z.string(),
  payment_mode: z.string(),
  cod_amount: z.number(),
  customer: z.object({
    name: z.string(),
    phone: z.string(),
    preferred_language: TmsPreferredLanguageSchema,
  }),
  address: TmsAddressSchema,
  /** Not safety-critical: tolerated when absent. */
  items: z.array(z.object({ sku: z.string(), name: z.string(), qty: z.number().int() })).default([]),
  /** Only present on `GET /v1/ndr?awb=` responses. */
  status: z.enum(["open", "closed"]).optional(),
});
export type TmsNdrEvent = z.infer<typeof TmsNdrEventSchema>;

export const TmsNdrPageSchema = z.object({
  data: z.array(TmsNdrEventSchema),
  page: z.number().int(),
  per_page: z.number().int(),
  total: z.number().int(),
  next_page: z.number().int().nullable(),
});
export type TmsNdrPage = z.infer<typeof TmsNdrPageSchema>;

/** Statuses observed live. Others are tolerated as strings but never treated as known. */
export const KNOWN_SHIPMENT_STATUSES = ["NDR", "REATTEMPT_SCHEDULED", "RTO_CONFIRMED"] as const;
/** Payment modes observed live. */
export const KNOWN_PAYMENT_MODES = ["COD", "PREPAID_PENDING"] as const;
/** Timeline events observed live. */
export const KNOWN_TIMELINE_EVENTS = [
  "DELIVERY_FAILED",
  "REATTEMPT_SCHEDULED",
  "ADDRESS_UPDATED",
  "PAYMENT_LINK_SENT",
  "RTO_CONFIRMED",
  "CUSTOMER_OPTED_OUT",
] as const;

export const TmsNextAttemptSchema = z.object({ date: z.string(), slot: z.string() }).nullable();

export const TmsTimelineEntrySchema = z.object({
  at: z.string(),
  event: z.string(),
  /** May contain PII (ADDRESS_UPDATED detail contains line1 + pincode). Never log. */
  detail: z.string(),
});

export const TmsShipmentSchema = z.object({
  awb: z.string().min(1),
  brand: z.string(),
  status: z.string().min(1),
  payment_mode: z.string(),
  cod_amount: z.number(),
  address: TmsAddressSchema,
  next_attempt: TmsNextAttemptSchema,
  opted_out: z.boolean(),
  timeline: z.array(TmsTimelineEntrySchema),
  /** Observed after a successful payment-mode write. Never manufactured locally. */
  payment_link: z.string().nullable().optional(),
});
export type TmsShipment = z.infer<typeof TmsShipmentSchema>;

/** Every write returns this snapshot (no brand/cod_amount/timeline). */
export const TmsWriteResponseSchema = z.object({
  awb: z.string().min(1),
  status: z.string().min(1),
  next_attempt: TmsNextAttemptSchema,
  address: TmsAddressSchema,
  payment_mode: z.string(),
  payment_link: z.string().nullable(),
  opted_out: z.boolean(),
});
export type TmsWriteResponse = z.infer<typeof TmsWriteResponseSchema>;

export const TmsPincodeSchema = z.object({
  pincode: z.string(),
  valid: z.boolean(),
  serviceable: z.boolean(),
});
export type TmsPincode = z.infer<typeof TmsPincodeSchema>;

/** Codes observed live. */
export const KNOWN_TMS_ERROR_CODES = [
  "UNAUTHORIZED",
  "NOT_FOUND",
  "INTERNAL",
  "RATE_LIMITED",
  "BAD_DATE",
  "BAD_SLOT",
  "BAD_PINCODE",
  "NOT_SERVICEABLE",
  "BAD_MODE",
  "OPTED_OUT",
] as const;
export const TmsErrorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});
export type TmsError = z.infer<typeof TmsErrorSchema>;

// ---- Write request bodies (documented and verified) ----
export const ReattemptRequestSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  slot: SlotSchema,
  note: z.string(),
});
export const AddressRequestSchema = z.object({
  line1: z.string().min(1),
  landmark: z.string().min(1),
  city: z.string().min(1),
  pincode: z.string().regex(/^\d{6}$/),
});
export const PaymentModeRequestSchema = z.object({ mode: z.literal("prepaid") });
export const RtoRequestSchema = z.object({ reason: z.string().min(1) });
export const OptOutRequestSchema = z.object({}).strict();

export type ReattemptRequest = z.infer<typeof ReattemptRequestSchema>;
export type AddressRequest = z.infer<typeof AddressRequestSchema>;
export type PaymentModeRequest = z.infer<typeof PaymentModeRequestSchema>;
export type RtoRequest = z.infer<typeof RtoRequestSchema>;

export const TenantCreateResponseSchema = z.object({
  tenant_id: z.string(),
  api_key: z.string(),
  ndr_events: z.number().int(),
});
