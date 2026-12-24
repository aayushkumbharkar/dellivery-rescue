/** Per-brand configuration (G2). Data, validated at load; invalid config falls back to the default. */
import { z } from "zod";
import { LanguageSchema } from "./domain";

export const BrandConfigSchema = z
  .object({
    tone: z.enum(["friendly", "formal"]).default("friendly"),
    supportedLanguages: z.array(LanguageSchema).min(1).default(["en", "hi", "hinglish", "ta"]),
    enabledActions: z
      .object({
        reattempt: z.boolean().default(true),
        address_update: z.boolean().default(true),
        payment_mode: z.boolean().default(true),
        rto: z.boolean().default(true),
      })
      .default({ reattempt: true, address_update: true, payment_mode: true, rto: true }),
    /** Delay before the single reminder (Q-B1, assumption). */
    reminderDelayMinutes: z.number().int().min(5).max(24 * 60).default(120),
    /** Delay after the reminder before the Ops hand-off. */
    escalateAfterReminderMinutes: z.number().int().min(5).max(24 * 60).default(120),
    /** Same-day offers stop after this IST hour (Q-B11, assumption). Validation still accepts today. */
    sameDayOfferCutoffHourIst: z.number().int().min(0).max(23).default(14),
    eligibleAttemptNumbers: z.array(z.number().int().min(1)).default([1, 2]),
    maxInvalidFieldAttempts: z.number().int().min(1).max(5).default(2),
  })
  .strict();

export type BrandConfig = z.infer<typeof BrandConfigSchema>;

export const DEFAULT_BRAND_CONFIG: BrandConfig = BrandConfigSchema.parse({});

/** Parse stored JSON; on any error return the default and report the failure. */
export function loadBrandConfig(raw: unknown): { config: BrandConfig; valid: boolean } {
  const parsed = BrandConfigSchema.safeParse(raw ?? {});
  return parsed.success ? { config: parsed.data, valid: true } : { config: DEFAULT_BRAND_CONFIG, valid: false };
}
