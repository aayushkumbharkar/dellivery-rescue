/**
 * Evaluator API (exact contract in src/shared/contracts/eval.ts).
 *
 * The routes exist only when EVAL_API_ENABLED === "true" (otherwise 404).
 *  POST /api/eval/conversations               {awb, tms_api_key} -> {conversation_id, messages:[{text}]}
 *  POST /api/eval/conversations/:id/messages  {text}             -> {messages:[{text}]}
 *
 * Every success body is parsed through the STRICT response schema before it is
 * sent, so no undocumented key can leak. Replies are returned only after the turn
 * (and any TMS write + verification) has completed: never 202, never "done"
 * before verification. Errors use {error:{code,message}} with codes only.
 *
 * The request body carries a TMS bearer key: it is never logged or echoed. It is
 * stored encrypted under the explicit evaluator tenant (R4, EVAL_TENANT_ID) and
 * decrypted server-side only for this conversation's own TMS calls.
 */
import { Hono, type Context } from "hono";
import { systemClock } from "../../domain/time/ist";
import {
  CreateConversationRequestSchema,
  CreateConversationResponseSchema,
  PostMessageRequestSchema,
  PostMessageResponseSchema,
} from "../../shared/contracts/eval";
import { evalTenantId } from "../config/tenants";
import { ensureTenant, TenantConfigError } from "../tms/client-factory";
import { handleMessage, MAX_MESSAGE_CHARS, startConversation, type ServiceDeps, type ServiceError } from "../conversations/service";
import { CONVERSATION_ID_RE, ConversationRepository } from "../db/conversation-repo";
import { configProblems, evalApiEnabled, type AppEnv } from "../env";

const MESSAGES: Record<string, string> = {
  NOT_FOUND: "Not found",
  BAD_REQUEST: "Invalid request",
  CONFIG_INVALID: "Service configuration is incomplete",
  PROVIDER_UNAVAILABLE: "The conversation model is not available",
  TMS_UNAUTHORIZED: "The TMS rejected the supplied key",
  TMS_REJECTED: "The TMS rejected the request",
  NDR_NOT_FOUND: "No NDR was found for this AWB",
  TMS_RATE_LIMITED: "The TMS rate limit was reached; retry later",
  TMS_UNAVAILABLE: "The TMS is temporarily unavailable",
  CREDENTIAL_TENANT_CONFLICT: "This key belongs to a different tenant",
  CREDENTIAL_UNAVAILABLE: "The stored TMS credential is no longer available",
  CONVERSATION_NOT_FOUND: "Conversation not found",
  CONVERSATION_BUSY: "Another message for this conversation is still being processed",
  TURN_SUPERSEDED: "The conversation changed while this message was processed; nothing was recorded, please resend",
  OPT_OUT_SAVED: "The opt-out is stored and in force; the conversation is busy, so its confirmation comes with the next message",
  OPT_OUT_NOT_RECORDED: "The opt-out could not be stored; please resend",
  CONVERSATION_STATE_UNAVAILABLE: "The conversation cannot be continued",
  MESSAGE_TOO_LONG: `Message text exceeds ${MAX_MESSAGE_CHARS} characters`,
};

const errorBody = (code: string, message?: string) => ({ error: { code, message: message ?? MESSAGES[code] ?? "Error" } });

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}

const badRequest = (fields: string[]) =>
  // Field NAMES only; never values (the body may contain a bearer key).
  errorBody("BAD_REQUEST", `Invalid or missing field(s): ${fields.join(", ") || "body"}`);

function serviceError(c: Context<{ Bindings: AppEnv }>, e: ServiceError) {
  if (e.retryAfterSeconds !== undefined) c.header("Retry-After", String(Math.max(1, Math.ceil(e.retryAfterSeconds))));
  return c.json(errorBody(e.code), e.status);
}

export function evalRoutes(overrides: Partial<ServiceDeps> = {}) {
  const r = new Hono<{ Bindings: AppEnv }>();
  const depsFor = (): ServiceDeps => ({ clock: systemClock, ...overrides });

  r.use("*", async (c, next) => {
    if (!evalApiEnabled(c.env)) return c.json(errorBody("NOT_FOUND"), 404);
    // R4: no evaluator traffic without an explicit, valid evaluator tenant and complete secrets.
    if (configProblems(c.env).length > 0 || evalTenantId(c.env) === null) return c.json(errorBody("CONFIG_INVALID"), 503);
    await next();
  });

  r.post("/conversations", async (c) => {
    const parsed = CreateConversationRequestSchema.safeParse(await readJson(c.req.raw));
    if (!parsed.success) return c.json(badRequest(parsed.error.issues.map((i) => i.path.join("."))), 400);
    const deps = depsFor();
    const tenantId = evalTenantId(c.env)!;
    try {
      await ensureTenant(c.env.DB, tenantId, "evaluator", "Evaluator", deps.clock.now(), "EVAL_TENANT_ID");
    } catch (e) {
      if (e instanceof TenantConfigError) return c.json(errorBody("CONFIG_INVALID"), 503); // EVAL_TENANT_ID names a production tenant
      throw e;
    }
    const res = await startConversation(c.env, deps, {
      tenantId,
      tenantKind: "evaluator",
      apiKey: parsed.data.tms_api_key,
      awb: parsed.data.awb,
      channel: "eval",
    });
    if (res.kind === "error") return serviceError(c, res);
    return c.json(CreateConversationResponseSchema.parse({ conversation_id: res.conversationId, messages: res.messages.map((text) => ({ text })) }), 200);
  });

  r.post("/conversations/:id/messages", async (c) => {
    const id = c.req.param("id");
    if (!CONVERSATION_ID_RE.test(id)) return c.json(errorBody("CONVERSATION_NOT_FOUND"), 404);
    const parsed = PostMessageRequestSchema.safeParse(await readJson(c.req.raw));
    // The customer wrote, although the message is refused here (service: customer_wrote_at).
    if (!parsed.success || parsed.data.text.length > MAX_MESSAGE_CHARS) await new ConversationRepository(c.env.DB, c.env.DATA_ENCRYPTION_KEY!).customerWrote(evalTenantId(c.env)!, id, depsFor().clock.now());
    if (!parsed.success) return c.json(badRequest(parsed.error.issues.map((i) => i.path.join("."))), 400);
    if (parsed.data.text.length > MAX_MESSAGE_CHARS) return c.json(errorBody("MESSAGE_TOO_LONG"), 400);
    const res = await handleMessage(c.env, depsFor(), evalTenantId(c.env)!, id, parsed.data.text);
    if (res.kind === "error") return serviceError(c, res);
    return c.json(PostMessageResponseSchema.parse({ messages: res.messages.map((text) => ({ text })) }), 200);
  });

  return r;
}
