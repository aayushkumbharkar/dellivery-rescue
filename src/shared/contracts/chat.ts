/**
 * Customer chat API (Stage 5), used by the Worker and the chat UI.
 * Every request carries the signed link token as `Authorization: Bearer <token>`.
 *
 *   GET  /api/chat/conversation                                  -> ChatView
 *   POST /api/chat/messages  {text, readback?}                   -> ChatView
 *   POST /api/chat/address   {line1?, landmark?, pincode}        -> ChatView
 *   POST /api/chat/stop      {}                                  -> ChatView
 *
 * Errors: {error:{code,message}}. Responses carry nothing beyond these keys.
 */
import { z } from "zod";
import { LanguageSchema } from "./domain";

export const CHAT_PHASES = [
  "open", // the agent will answer
  "collecting", // asking for address fields
  "confirm", // a readback awaits yes / no
  "pending", // an action is executing; not verified
  "done", // verified in the delivery system
  "team_follow_up", // a person has to check; nothing is claimed
  "with_team", // a person has taken over
  "closed",
  "stopped",
] as const;

export const ADDRESS_FIELDS = ["line1", "landmark", "pincode"] as const;
export type AddressField = (typeof ADDRESS_FIELDS)[number];
export const MAX_ADDRESS_FIELD_CHARS = 200;

export const ChatMessageSchema = z
  .object({
    id: z.string(),
    from: z.enum(["customer", "agent", "team"]),
    text: z.string(),
    language: LanguageSchema.nullable(),
    at: z.number(),
  })
  .strict();
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

export const ChatViewSchema = z
  .object({
    brand: z.string(),
    language: LanguageSchema,
    phase: z.enum(CHAT_PHASES),
    /** Fields the address form must collect now; empty when an address cannot be submitted. */
    addressFields: z.array(z.enum(ADDRESS_FIELDS)),
    /** True when the form should be open without being asked for. */
    addressExpected: z.boolean(),
    /** Names the readback on screen; a yes / no sent with an older one gets 409 TURN_SUPERSEDED. */
    readback: z.number().int().nullable(),
    messages: z.array(ChatMessageSchema),
    /** Present only in the public demo: the shipment and its TMS are simulated, and the page says so. */
    demo: z.literal(true).optional(),
  })
  .strict();
export type ChatView = z.infer<typeof ChatViewSchema>;
export type ChatPhase = ChatView["phase"];

export const ChatMessageRequestSchema = z.object({ text: z.string().trim().min(1), readback: z.number().int().optional() });

// One line each: a form value is a single message to the engine.
const field = z
  .string()
  .transform((s) => s.replace(/\s+/g, " ").trim())
  .pipe(z.string().min(1).max(MAX_ADDRESS_FIELD_CHARS));

export const ChatAddressRequestSchema = z.object({
  line1: field.optional(),
  landmark: field.optional(),
  pincode: z.string().trim().regex(/^\d{6}$/),
});
export type ChatAddressRequest = z.infer<typeof ChatAddressRequestSchema>;
