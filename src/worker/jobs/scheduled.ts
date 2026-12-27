/**
 * Cron work (every 5 minutes): bounded NDR polling for the deployment tenant
 * and recovery of stale ledger claims. Everything is resumable from D1, so a
 * killed invocation loses nothing; each step is independent.
 */
import { ActionExecutor, type ExecuteResult } from "../../domain/ledger/executor";
import type { ActionRecord } from "../../domain/ledger/ledger";
import { createLogger } from "../../domain/logging/logger";
import type { TmsPort } from "../../tms/port";
import { systemClock, type Clock } from "../../domain/time/ist";
import { verifiedShipmentSync } from "../conversations/service";
import { D1ActionLedger } from "../db/d1-action-ledger";
import { timelineStmt } from "../db/timeline";
import type { AppEnv } from "../env";
import { NdrIngestor } from "../ingest/ndr-ingestor";
import { DEFAULT_POLLER_CONFIG, NdrPoller, type RunReport } from "../ingest/ndr-poller";
import { credentialStore, ensureDeploymentTenant, TenantConfigError, tmsClientForKey, type ClientDeps } from "../tms/client-factory";

/** Small on purpose: each recovery costs up to ~8 D1 statements of the invocation's 50, and the polls still have to run. */
export const STALE_RECOVERY_BATCH = 4;

export interface ScheduledReport {
  tenant: string | null;
  open?: RunReport["outcome"];
  closed?: RunReport["outcome"];
  recovered: number;
  /** Overdue reminder timers handed back to their ConversationActor (alarm recovery). */
  reminders: number;
  skipped?: string;
}

/**
 * Alarm recovery: D1 reminder_jobs is the source of truth. A job still
 * 'scheduled' well past its due time (e.g. a DO alarm that was never set
 * because the DO call failed after the D1 insert) is re-armed on its actor,
 * which re-runs the idempotent timer (D1 conditional claims make a second
 * firing a no-op).
 */
export const REMINDER_SWEEP_GRACE_MS = 2 * 60_000;
export const REMINDER_SWEEP_BATCH = 25;

export async function sweepDueReminders(env: AppEnv, now: number): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT j.tenant_id, j.conversation_id FROM reminder_jobs j
     WHERE j.status = 'scheduled' AND j.due_at < ? ORDER BY j.due_at LIMIT ?`,
  )
    .bind(now - REMINDER_SWEEP_GRACE_MS, REMINDER_SWEEP_BATCH)
    .all<{ tenant_id: string; conversation_id: string }>();
  let n = 0;
  for (const r of results) {
    const stub = env.CONVERSATION_ACTOR.get(env.CONVERSATION_ACTOR.idFromName(r.conversation_id));
    // Counts alarms that had been lost and are re-armed (an armed alarm is left alone).
    if (await stub.ensureTimer(r.tenant_id, r.conversation_id)) n++;
  }
  return n;
}

/**
 * What the turn that died would have recorded: the outcome on the shipment timeline (M4.4) and, when
 * verified, the local shipment and case. A case someone has since resolved or closed is left alone.
 */
function recoveredStmts(db: D1Database, a: ActionRecord, r: ExecuteResult, now: number): D1PreparedStatement[] {
  const event = r.outcome === "verified" ? "action_verified" : r.outcome === "needs_human_review" ? "action_needs_human_review" : r.outcome === "failed" ? "action_failed" : "policy_denied";
  const stmts = [
    timelineStmt(db, { tenantId: a.tenantId, shipmentId: a.shipmentId, caseId: a.caseId, conversationId: null, eventType: event, actor: "system", detail: { action_id: a.id, action_type: a.actionType, outcome: r.outcome, code: r.code ?? null, reconciled: r.reconciled ?? false, stage: "recovery" }, at: now }),
  ];
  if (r.outcome === "verified") stmts.push(...verifiedShipmentSync(db, a.tenantId, a.shipmentId, a.actionType, a.payload, now));
  if (a.actionType === "opt_out") return stmts;
  const kase = (status: string, outcome: string | null) =>
    stmts.push(db.prepare("UPDATE ndr_cases SET status = ?, outcome = COALESCE(?, outcome), updated_at = ? WHERE tenant_id = ? AND id = ? AND status NOT IN ('resolved', 'closed')").bind(status, outcome, now, a.tenantId, a.caseId));
  if (r.outcome === "verified") kase("resolved", a.actionType === "reattempt" ? "reattempt_scheduled" : a.actionType);
  else if (r.outcome === "needs_human_review") kase("needs_ops_review", null);
  return stmts;
}

/** Another tenant's action is read and completed with that tenant's own credential, never the deployment's. */
async function portFor(env: AppEnv, a: ActionRecord, now: number, deps: ClientDeps): Promise<TmsPort> {
  const store = credentialStore(env);
  const conv = await env.DB.prepare("SELECT credential_id FROM conversations WHERE tenant_id = ? AND case_id = ? ORDER BY rowid DESC LIMIT 1").bind(a.tenantId, a.caseId).first<{ credential_id: string | null }>();
  const key = conv?.credential_id ? await store.getKeyById(a.tenantId, conv.credential_id, now) : await store.getKey(a.tenantId, now);
  if (key) return tmsClientForKey(env, key, "background", deps);
  // No usable key: the state cannot be read, so the executor hands the action to a person.
  const refused = { kind: "rejected", status: 401, code: "CREDENTIAL_UNAVAILABLE" } as const;
  return { getShipment: async () => refused, getPincode: async () => refused, write: async () => refused };
}

export async function runScheduled(env: AppEnv, clock: Clock = systemClock, deps: ClientDeps = {}): Promise<ScheduledReport> {
  const log = createLogger(undefined, { base: { component: "cron" } });
  // Reminder recovery runs for every tenant (evaluator included) and needs no deployment key.
  const reminders = await sweepDueReminders(env, clock.now()).catch((e: unknown) => {
    log.error("reminder_sweep_failed", { error: e instanceof Error ? e.name : "unknown" });
    return 0;
  });
  let tenant: string | null;
  try {
    tenant = await ensureDeploymentTenant(env, clock.now());
  } catch (e) {
    // R4: never poll under a guessed tenant. Names only.
    const setting = e instanceof TenantConfigError ? e.setting : "UNKNOWN";
    log.error("cron_skipped", { reason: "TENANT_CONFIG", setting });
    return { tenant: null, recovered: 0, reminders, skipped: `TENANT_CONFIG:${setting}` };
  }
  if (!tenant || !env.TMS_API_KEY) {
    log.info("cron_skipped", { reason: "NO_TMS_KEY" });
    return { tenant: null, recovered: 0, reminders, skipped: "NO_TMS_KEY" };
  }
  const background = await tmsClientForKey(env, env.TMS_API_KEY, "background", deps);
  const ingestor = new NdrIngestor(env.DB, { dataKeyB64: env.DATA_ENCRYPTION_KEY ?? "", identityHmacKeyB64: env.IDENTITY_HMAC_KEY ?? "" });
  const poller = new NdrPoller(env.DB, background, ingestor, clock);
  const report: ScheduledReport = { tenant, recovered: 0, reminders };

  // 1. Stale action recovery first: it finishes customer-visible work.
  try {
    const ledger = new D1ActionLedger(env.DB, env.DATA_ENCRYPTION_KEY ?? "");
    for (const a of await ledger.findStale(clock.now(), STALE_RECOVERY_BATCH)) {
      try {
        const port = a.tenantId === tenant ? background : await portFor(env, a, clock.now(), deps);
        const r = await new ActionExecutor(port, ledger, clock).recover(a.id);
        if (r.code !== "RECOVERY_NOT_CLAIMED") {
          report.recovered++;
          await env.DB.batch(recoveredStmts(env.DB, a, r, clock.now()));
        }
        log.info("action_recovered", { action_id: a.id, outcome: r.outcome, code: r.code ?? null });
      } catch (e) {
        // One bad action must not hold up the rest.
        log.error("action_recovery_failed", { action_id: a.id, error: e instanceof Error ? e.name : "unknown" });
      }
    }
  } catch (e) {
    log.error("action_recovery_failed", { error: e instanceof Error ? e.name : "unknown" });
  }

  // 2. Open feed (drives outreach), then 3. closed reconciliation (lower priority).
  for (const feed of ["ndr_open", "ndr_closed"] as const) {
    try {
      const r = await poller.run(tenant, DEFAULT_POLLER_CONFIG[feed]);
      report[feed === "ndr_open" ? "open" : "closed"] = r.outcome;
      log.info("poll_run", { feed, outcome: r.outcome, pages: r.pages, new: r.ingest.new, duplicates: r.ingest.duplicates, invalid: r.ingest.invalid, error_code: r.errorCode ?? null });
    } catch (e) {
      log.error("poll_run_failed", { feed, error: e instanceof Error ? e.name : "unknown" });
    }
  }
  return report;
}
