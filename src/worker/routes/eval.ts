/**
 * Evaluator API (exact contract in src/shared/contracts/eval.ts).
 *
 * Stage 1 status: ROUTES AND VALIDATION ONLY. When EVAL_API_ENABLED !== "true"
 * the routes do not exist (404). When enabled, a valid request returns
 * 501 NOT_IMPLEMENTED — it is never reported as working before Stage 3 wires
 * the TMS adapter + ConversationEngine behind it.
 *
 * The request body carries a TMS bearer key: it is never logged, echoed or stored
 * in plaintext (Stage 3 stores ciphertext + HMAC fingerprint in tms_credentials).
 */
import { Hono } from "hono";
import { CreateConversationRequestSchema, PostMessageRequestSchema } from "../../shared/contracts/eval";
import { evalApiEnabled, type AppEnv } from "../env";

export const evalRoutes = new Hono<{ Bindings: AppEnv }>();

const notFound = { error: { code: "NOT_FOUND", message: "Not found" } };
const notImplemented = {
  error: { code: "NOT_IMPLEMENTED", message: "The evaluator API is defined but not implemented in Stage 1." },
};

evalRoutes.use("*", async (c, next) => {
  if (!evalApiEnabled(c.env)) return c.json(notFound, 404);
  await next();
});

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return undefined;
  }
}

const badRequest = (fields: string[]) => ({
  // Field NAMES only; never values (the body may contain a bearer key).
  error: { code: "BAD_REQUEST", message: `Invalid or missing field(s): ${fields.join(", ") || "body"}` },
});

evalRoutes.post("/conversations", async (c) => {
  const parsed = CreateConversationRequestSchema.safeParse(await readJson(c.req.raw));
  if (!parsed.success) return c.json(badRequest(parsed.error.issues.map((i) => i.path.join("."))), 400);
  return c.json(notImplemented, 501);
});

evalRoutes.post("/conversations/:id/messages", async (c) => {
  const parsed = PostMessageRequestSchema.safeParse(await readJson(c.req.raw));
  if (!parsed.success) return c.json(badRequest(parsed.error.issues.map((i) => i.path.join("."))), 400);
  return c.json(notImplemented, 501);
});
