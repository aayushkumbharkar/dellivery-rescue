/**
 * Worker entry (Stage 1): health/readiness, flag-gated evaluator routes,
 * Durable Object exports and a no-op scheduled handler.
 *
 * Request logs carry method, path and status only — never bodies, headers,
 * query strings or bearer keys.
 */
import { Hono } from "hono";
import { configProblems, evalApiEnabled, type AppEnv } from "./env";
import { evalRoutes } from "./routes/eval";

export { ConversationActor } from "./durable/conversation-actor";
export { TmsKeyGate } from "./durable/tms-key-gate";

export const app = new Hono<{ Bindings: AppEnv }>();

app.get("/api/health", (c) =>
  c.json({ status: "ok", service: "dellivery-rescue", stage: 1, env: c.env.APP_ENV, llm_provider: c.env.LLM_PROVIDER }),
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

app.route("/api/eval", evalRoutes);

app.notFound((c) => c.json({ error: { code: "NOT_FOUND", message: "Not found" } }, 404));

app.onError((err, c) => {
  // Error name only: messages can contain request data.
  console.error(JSON.stringify({ level: "error", path: new URL(c.req.url).pathname, error: err instanceof Error ? err.name : "unknown" }));
  return c.json({ error: { code: "INTERNAL", message: "Internal error" } }, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, _env: AppEnv, _ctx: ExecutionContext): Promise<void> {
    // Stage 1: intentionally a no-op. Stage 2 adds NDR polling (via TmsKeyGate, background priority).
    console.log(JSON.stringify({ level: "info", event: "cron_noop", cron: controller.cron, stage: 1 }));
  },
} satisfies ExportedHandler<AppEnv>;
