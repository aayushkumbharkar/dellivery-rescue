/**
 * Customer chat API (contract in src/shared/contracts/chat.ts).
 *
 * The signed link token (Authorization: Bearer) is verified on EVERY request and
 * is the only thing that names the tenant and conversation; nothing in a path or
 * body does. Turns go through the same handleMessage path as every other channel,
 * so eligibility, STOP, readback and verified writes are unchanged. The token,
 * message text and address values are never logged or echoed in errors.
 */
import { Hono, type Context } from "hono";
import { systemClock } from "../../domain/time/ist";
import { ChatAddressRequestSchema, ChatMessageRequestSchema, ChatViewSchema } from "../../shared/contracts/chat";
import { chatView } from "../chat/view";
import { verifyChatLink, type ChatLinkRef } from "../chat/link";
import { handleMessage, MAX_MESSAGE_CHARS, submitStructuredAddress, type ServiceDeps, type ServiceError } from "../conversations/service";
import { ConversationRepository, CONVERSATION_ID_RE, type ConversationRow } from "../db/conversation-repo";
import { configProblems, type AppEnv } from "../env";

const MESSAGES: Record<string, string> = {
  BAD_REQUEST: "Invalid request",
  LINK_INVALID: "This chat link is not valid",
  LINK_EXPIRED: "This chat link has expired",
  CONFIG_INVALID: "The chat is not available right now",
  CONVERSATION_NOT_FOUND: "Conversation not found",
  CONVERSATION_BUSY: "Your previous message is still being processed",
  TURN_SUPERSEDED: "The conversation changed; nothing was recorded, please send again",
  OPT_OUT_SAVED: "Your request to stop is saved; you will not get more messages about this order",
  OPT_OUT_NOT_RECORDED: "We could not save your request to stop yet; please send it again",
  ADDRESS_NOT_EXPECTED: "The address cannot be changed in this chat now",
  MESSAGE_TOO_LONG: `Message text exceeds ${MAX_MESSAGE_CHARS} characters`,
};
/** Every other service code (TMS, credential, provider) is one retryable customer message. */
const errorBody = (code: string, message?: string) => ({ error: { code, message: message ?? MESSAGES[code] ?? "We could not process that right now" } });

type Vars = { Bindings: AppEnv; Variables: { link: ChatLinkRef } };

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}

/** Field NAMES only; never values. */
const badRequest = (c: Context<Vars>, fields: string[]) => c.json(errorBody("BAD_REQUEST", `Invalid or missing field(s): ${fields.join(", ") || "body"}`), 400);

function serviceError(c: Context<Vars>, e: ServiceError) {
  if (e.retryAfterSeconds !== undefined) c.header("Retry-After", String(Math.max(1, Math.ceil(e.retryAfterSeconds))));
  return c.json(errorBody(e.code), e.status);
}

export function chatRoutes(overrides: Partial<ServiceDeps> = {}) {
  const r = new Hono<Vars>();
  const deps: ServiceDeps = { clock: systemClock, ...overrides };
  // The middleware below refuses a missing or malformed key before any route runs.
  const repoFor = (env: AppEnv) => new ConversationRepository(env.DB, env.DATA_ENCRYPTION_KEY!);

  r.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (configProblems(c.env).length > 0) return c.json(errorBody("CONFIG_INVALID"), 503);
    const token = /^Bearer (\S+)$/.exec(c.req.header("authorization") ?? "")?.[1];
    const link = token ? await verifyChatLink(c.env.CHAT_LINK_SECRET!, token, deps.clock.now()) : null;
    if (!link?.ok) return c.json(errorBody(link?.code ?? "LINK_INVALID"), 401);
    c.set("link", { tenantId: link.tenantId, conversationId: link.conversationId });
    await next();
  });

  /** The linked conversation, looked up under the link's tenant only. */
  const load = async (c: Context<Vars>): Promise<ConversationRow | null> => {
    const { tenantId, conversationId } = c.get("link");
    return CONVERSATION_ID_RE.test(conversationId) ? repoFor(c.env).get(tenantId, conversationId) : null;
  };
  const notFound = (c: Context<Vars>) => c.json(errorBody("CONVERSATION_NOT_FOUND"), 404);
  const respond = async (c: Context<Vars>) => {
    const row = await load(c);
    return row ? c.json(ChatViewSchema.parse(await chatView(c.env, repoFor(c.env), row)), 200) : notFound(c);
  };
  const turn = async (c: Context<Vars>, text: string, readback?: number) => {
    const { tenantId, conversationId } = c.get("link");
    const res = await handleMessage(c.env, deps, tenantId, conversationId, text, readback);
    return res.kind === "error" ? serviceError(c, res) : respond(c);
  };

  /** The customer wrote, although the message is refused here (service: customer_wrote_at). */
  const wrote = async (c: Context<Vars>) => {
    const { tenantId, conversationId } = c.get("link");
    await repoFor(c.env).customerWrote(tenantId, conversationId, deps.clock.now());
  };

  r.get("/conversation", respond);

  r.post("/messages", async (c) => {
    const parsed = ChatMessageRequestSchema.safeParse(await readJson(c.req.raw));
    if (!parsed.success || parsed.data.text.length > MAX_MESSAGE_CHARS) await wrote(c);
    if (!parsed.success) return badRequest(c, parsed.error.issues.map((i) => i.path.join(".")));
    if (parsed.data.text.length > MAX_MESSAGE_CHARS) return c.json(errorBody("MESSAGE_TOO_LONG"), 400);
    if (!(await load(c))) return notFound(c);
    return turn(c, parsed.data.text, parsed.data.readback);
  });

  r.post("/stop", async (c) => {
    if (!(await load(c))) return notFound(c);
    return turn(c, "STOP");
  });

  r.post("/address", async (c) => {
    const parsed = ChatAddressRequestSchema.safeParse(await readJson(c.req.raw));
    await wrote(c); // whichever check below refuses it
    if (!parsed.success) return badRequest(c, parsed.error.issues.map((i) => i.path.join(".")));
    const row = await load(c);
    if (!row) return notFound(c);
    const { addressFields } = await chatView(c.env, repoFor(c.env), row);
    if (addressFields.length === 0) return c.json(errorBody("ADDRESS_NOT_EXPECTED"), 409);
    const missing = addressFields.filter((f) => !parsed.data[f]);
    if (missing.length > 0) return badRequest(c, missing);
    const res = await submitStructuredAddress(c.env, deps, row.tenant_id, row.id, parsed.data);
    return res.kind === "error" ? serviceError(c, res) : respond(c);
  });

  return r;
}
