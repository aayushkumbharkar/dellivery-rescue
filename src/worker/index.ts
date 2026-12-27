/**
 * Worker entry: health/readiness, flag-gated evaluator routes, the TMS webhook
 * receiver, Durable Object exports and the scheduled handler (Stage 2: NDR
 * polling + stale-action recovery).
 *
 * Request logs carry method, path and status only — never bodies, headers,
 * query strings or bearer keys.
 */
import { Hono } from "hono";
import { configProblems, evalApiEnabled, type AppEnv } from "./env";
import { runScheduled } from "./jobs/scheduled";
import type { ServiceDeps } from "./conversations/service";
import { BUSY_RETRY_SECONDS, isDatabaseBusy, withReadRetry } from "./db/read-retry";
import { chatRoutes } from "./routes/chat";
import { consoleRoutes } from "./routes/console";
import { demoRoutes } from "./routes/demo";
import { evalRoutes } from "./routes/eval";
import { webhookRoutes } from "./routes/webhooks";

export { ConversationActor } from "./durable/conversation-actor";
export { GuestLimiter } from "./durable/guest-limiter";
export { TmsKeyGate } from "./durable/tms-key-gate";
export { DemoTms } from "./demo/demo-tms";

/**
 * Builds the app. Tests (and the gold API eval) pass service overrides: a fake clock,
 * a fake TMS transport, a spy provider, a log sink, armTimers=false.
 */
export function createApp(deps: Partial<ServiceDeps> = {}) {
const app = new Hono<{ Bindings: AppEnv }>();

app.get("/api/health", (c) =>
  c.json({ status: "ok", service: "dellivery-rescue", stage: 4, env: c.env.APP_ENV, llm_provider: c.env.LLM_PROVIDER }),
);

app.get("/api/ready", async (c) => {
  let database = false;
  try {
    // Confirms the binding works AND the initial migration has been applied.
    await c.env.DB.prepare("SELECT count(*) AS n FROM tenants").first();
    database = true;
  } catch {
    database = false;
  }
  const problems = configProblems(c.env);
  const ready = database && problems.length === 0;
  return c.json(
    {
      ready,
      checks: { database, config: problems.length === 0 },
      // Names only, never values.
      missing_or_invalid_config: problems,
      eval_api_enabled: evalApiEnabled(c.env),
    },
    ready ? 200 : 503,
  );
});

// Reads survive a moment of database overload; it repeats no write.
app.use("/api/*", async (c, next) => {
  if (c.env.DB) c.env = { ...c.env, DB: withReadRetry(c.env.DB) };
  await next();
});

app.route("/api/chat", chatRoutes(deps));
app.route("/api/demo", demoRoutes(deps));
app.route("/api/eval", evalRoutes(deps));
app.route("/api/webhooks", webhookRoutes());
app.route("/api/console", consoleRoutes(deps));

app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404));

app.onError((err, c) => {
  // Error name only: messages can contain request data.
  console.error(JSON.stringify({ level: "error", path: new URL(c.req.url).pathname, error: err instanceof Error ? err.name : "unknown" }));
  // The public demo says that this passes. A failed write may still have been stored, so it does not say "nothing happened".
  if (isDatabaseBusy(err) && /^\/api\/(console|demo)\//.test(c.req.path)) {
    c.header("Retry-After", String(BUSY_RETRY_SECONDS));
    const message = c.req.method === "GET" ? `The demo is very busy. Try again in ${BUSY_RETRY_SECONDS} seconds` : `The demo is very busy, and this may not have been saved. Wait ${BUSY_RETRY_SECONDS} seconds and check the case before you repeat it`;
    return c.json({ error: { code: "DATABASE_BUSY", message } }, 503);
  }
  return c.json({ error: { code: "INTERNAL", message: "Internal error" } }, 500);
});

return app;
}

export const app = createApp();

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: AppEnv, ctx: ExecutionContext): Promise<void> {
    // Stage 2: stale-action recovery + bounded NDR polling (TmsKeyGate, background priority).
    ctx.waitUntil(runScheduled(env).then(() => undefined));
  },
} satisfies ExportedHandler<AppEnv>;
