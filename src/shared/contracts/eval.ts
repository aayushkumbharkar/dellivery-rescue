/**
 * Public evaluator contract — preserve EXACTLY (docs/implementation_contract.md).
 * Requests: required keys are validated; unknown extra keys are ignored (not rejected),
 * so the evaluator is never refused for sending additional fields.
 * Responses: strict — nothing beyond the documented keys is ever returned.
 */
import { z } from "zod";

export const EvalMessageSchema = z.object({ text: z.string() }).strict();

export const CreateConversationRequestSchema = z.object({
  awb: z.string().trim().min(1),
  tms_api_key: z.string().min(1),
});
export type CreateConversationRequest = z.infer<typeof CreateConversationRequestSchema>;

export const CreateConversationResponseSchema = z
  .object({
    conversation_id: z.string().min(1),
    messages: z.array(EvalMessageSchema),
  })
  .strict();
export type CreateConversationResponse = z.infer<typeof CreateConversationResponseSchema>;

export const PostMessageRequestSchema = z.object({ text: z.string() });
export type PostMessageRequest = z.infer<typeof PostMessageRequestSchema>;

export const PostMessageResponseSchema = z
  .object({ messages: z.array(EvalMessageSchema) })
  .strict();
export type PostMessageResponse = z.infer<typeof PostMessageResponseSchema>;

export const EVAL_ROUTES = {
  createConversation: "/api/eval/conversations",
  postMessage: "/api/eval/conversations/:id/messages",
} as const;
