/**
 * Cron work (every 5 minutes): bounded NDR polling for the deployment tenant
 * and recovery of stale ledger claims. Everything is resumable from D1, so a
 * killed invocation loses nothing; each step is independent.
 */
import { ActionExecutor, type ExecuteOutcome } from "../../domain/ledger/executor";
import { IN_FLIGHT_STATUSES, type ActionRecord } from "../../domain/ledger/ledger";
import { createLogger } from "../../domain/logging/logger";
import type { TmsPort } from "../../tms/port";
import { systemClock, type Clock } from "../../domain/time/ist";
import { GIVEN_UP_CODES, outcomeStmts } from "../conversations/service";
import { D1ActionLedger } from "../db/d1-action-ledger";
import { OUTCOME_EVENTS_SQL } from "../db/timeline";
import type { AppEnv } from "../env";
import { NdrIngestor } from "../ingest/ndr-ingestor";
import { DEFAULT_POLLER_CONFIG, NdrPoller, type RunReport } from "../ingest/ndr-poller";
import { purgeUnusedGuests, sweepGuestTakeovers } from "../console/guest";
import { credentialStore, ensureDeploymentTenant, TenantConfigError, tmsClientForKey, type ClientDeps } from "../tms/client-factory";

/**
 * D1 Free allows 50 queries per invocation. Recovering one action takes up to about 30, polling both feeds about
 * 25 and more with new NDRs, so one run does one or the other: recovery first, but every third run polls.
 */
export const STALE_RECOVERY_BATCH = 1;
const RUN_EVERY_MS = 5 * 60_000;
export const isPollingRun = (now: number): boolean => Math.floor(now / RUN_EVERY_MS) % 3 === 2;
/** A write still open after this long is shown to a person; recovery goes on. */
export const HAND_OVER_AFTER_MS = 60 * 60_000;

/** A finished write whose case never heard of it (the Worker died in between) is recorded after this long. */
export const LATE_OUTCOME_AFTER_MS = 5 * 60_000;
const LATE_OUTCOME_WINDOW_MS = 24 * 60 * 60_000;
const LATE_OUTCOME_BATCH = 2;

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

/**
 * Asked at the moment of sending: a write the customer confirmed (or an operator made) is not completed for
 * them once someone took the chat over or the customer has written again. Whoever has it now decides; if the
 * customer's message could not be taken (busy, TMS down), nobody has it, and the case goes to a person.
 */
async function movedOn(env: AppEnv, a: ActionRecord): Promise<string | null> {
  const row = await env.DB.prepare(
    `SELECT MAX(COALESCE(last_inbound_at > ?1 OR takeover_at > ?1, 0) OR (state = 'human_takeover' AND ?2 <> 'operator')) AS moved, MAX(COALESCE(customer_wrote_at > ?1, 0)) AS wrote
     FROM conversations WHERE tenant_id = ?3 AND shipment_id = ?4`,
  )
    .bind(a.requestedAt, a.createdBy, a.tenantId, a.shipmentId)
    .first<{ moved: number | null; wrote: number | null }>();
  return row?.moved ? "CONVERSATION_MOVED_ON" : row?.wrote ? "CUSTOMER_WROTE_AGAIN" : null;
}

/**
 * The ledger row is final before its case, shipment and timeline are written. If the Worker died in
 * between, they are written here, once: the timeline event is the mark. Of the cancelled ones only those a
 * customer had confirmed and recovery gave up matter; the others changed nothing.
 */
async function recordLateOutcomes(env: AppEnv, now: number, onError: (id: string, e: unknown) => void): Promise<void> {
  const ledger = new D1ActionLedger(env.DB, env.DATA_ENCRYPTION_KEY ?? "");
  const { results } = await env.DB.prepare(
    `SELECT a.id, a.tenant_id, a.shipment_id, a.case_id, a.action_type, a.status, a.last_error_code, a.updated_at, a.consumed_at FROM shipment_actions a
     WHERE a.status IN ('verified', 'failed', 'cancelled', 'needs_human_review') AND (a.status <> 'cancelled' OR a.last_error_code IN (${GIVEN_UP_CODES.map((c) => `'${c}'`).join(", ")}))
       AND a.updated_at BETWEEN ? AND ?
       AND NOT EXISTS (SELECT 1 FROM shipment_timeline t WHERE t.tenant_id = a.tenant_id AND t.shipment_id = a.shipment_id AND t.event_type IN (${OUTCOME_EVENTS_SQL}) AND json_extract(t.detail_json, '$.action_id') = a.id)
     ORDER BY a.updated_at LIMIT ?`,
  )
    .bind(now - LATE_OUTCOME_WINDOW_MS, now - LATE_OUTCOME_AFTER_MS, LATE_OUTCOME_BATCH)
    .all<{ id: string; tenant_id: string; shipment_id: string; case_id: string | null; action_type: ActionRecord["actionType"]; status: ActionRecord["status"]; last_error_code: string | null; updated_at: number; consumed_at: number | null }>();
  for (const f of results) {
    try {
      // Without its payload (it cannot be decrypted) the outcome is still recorded.
      const payload = await ledger.get(f.id).then((a) => a?.payload ?? null, (e: unknown) => (onError(f.id, e), null));
      const outcome: ExecuteOutcome = f.status === "cancelled" ? "blocked" : (f.status as ExecuteOutcome);
      const a = { id: f.id, tenantId: f.tenant_id, shipmentId: f.shipment_id, caseId: f.case_id, actionType: f.action_type, payload };
      const stmts = outcomeStmts(env.DB, a, { outcome, actionType: f.action_type, actionId: f.id, ...(f.last_error_code ? { code: f.last_error_code } : {}) }, now, "late", f.updated_at);
      // A booking whose delivery attempt is over: only the event, which comes last. Shipment and case have moved on.
      await env.DB.batch(f.consumed_at === null ? stmts : stmts.slice(-1));
    } catch (e) {
      onError(f.id, e);
    }
  }
}

/** Whatever keeps a write open (TMS down, unreadable row, a queue): after an hour a person sees the case. */
async function flagLongOpen(env: AppEnv, now: number): Promise<void> {
  await env.DB.prepare(
    `UPDATE ndr_cases SET status = 'needs_ops_review', updated_at = ?1 WHERE status NOT IN ('needs_ops_review', 'resolved', 'closed')
       AND id IN (SELECT a.case_id FROM shipment_actions a WHERE a.status IN (${IN_FLIGHT_STATUSES.map((x) => `'${x}'`).join(", ")}) AND a.action_type <> 'opt_out' AND a.created_at < ?2)`,
  )
    .bind(now, now - HAND_OVER_AFTER_MS)
    .run();
}

/**
 * Stale action recovery, for every tenant with its own credential: it finishes customer-visible work, so
 * it depends neither on the deployment's TMS key nor on its tenant settings.
 */
async function recoverStaleActions(env: AppEnv, clock: Clock, deps: ClientDeps): Promise<{ recovered: number; tried: boolean }> {
  const log = createLogger(undefined, { base: { component: "cron" } });
  let recovered = 0;
  let tried = false;
  const failed = (id: string | null, e: unknown) => log.error("action_recovery_failed", { action_id: id, error: e instanceof Error ? e.name : "unknown" });
  try {
    const ledger = new D1ActionLedger(env.DB, env.DATA_ENCRYPTION_KEY ?? "");
    await flagLongOpen(env, clock.now());
    // Turn leases run on wall time.
    const stale = isPollingRun(clock.now()) ? [] : await ledger.findStale(clock.now(), STALE_RECOVERY_BATCH, (a) => log.error("action_unreadable", { action_id: a.id }), Date.now());
    for (const a of stale) {
      tried = true;
      try {
        const r = await new ActionExecutor(await portFor(env, a, clock.now(), deps), ledger, clock, () => movedOn(env, a)).recover(a.id);
        if (r.code !== "RECOVERY_NOT_CLAIMED") {
          recovered++;
          await env.DB.batch(outcomeStmts(env.DB, a, r, clock.now(), "recovery"));
        }
        log.info("action_recovered", { action_id: a.id, outcome: r.outcome, code: r.code ?? null });
      } catch (e) {
        // One bad action must not hold up the rest, now or at the next run: it goes to the back of the queue.
        failed(a.id, e);
        await ledger.postpone(a.id, clock.now()).catch(() => undefined);
      }
    }
    if (!tried) await recordLateOutcomes(env, clock.now(), failed);
  } catch (e) {
    failed(null, e);
  }
  return { recovered, tried };
}

export async function runScheduled(env: AppEnv, clock: Clock = systemClock, deps: ClientDeps = {}): Promise<ScheduledReport> {
  const log = createLogger(undefined, { base: { component: "cron" } });
  // Reminder recovery runs for every tenant (evaluator included) and needs no deployment key.
  const reminders = await sweepDueReminders(env, clock.now()).catch((e: unknown) => {
    log.error("reminder_sweep_failed", { error: e instanceof Error ? e.name : "unknown" });
    return 0;
  });
  let tenant: string | null = null;
  let badSetting: string | null = null;
  try {
    // Before recovery: it activates a rotated deployment key for its tenant.
    tenant = await ensureDeploymentTenant(env, clock.now());
  } catch (e) {
    // R4: never poll under a guessed tenant. Names only.
    badSetting = e instanceof TenantConfigError ? e.setting : "UNKNOWN";
  }
  const { recovered, tried } = await recoverStaleActions(env, clock, deps);
  // Query budget: only on a run that neither recovers nor polls. An abandoned chat can also be taken over at once.
  if (!tried && !isPollingRun(clock.now())) {
    await sweepGuestTakeovers(env, { ...deps, clock }).catch((e: unknown) => log.error("guest_sweep_failed", { error: e instanceof Error ? e.name : "unknown" }));
    await purgeUnusedGuests(env, clock.now()).catch((e: unknown) => log.error("guest_purge_failed", { error: e instanceof Error ? e.name : "unknown" }));
  }
  if (badSetting !== null) {
    log.error("cron_skipped", { reason: "TENANT_CONFIG", setting: badSetting });
    return { tenant: null, recovered, reminders, skipped: `TENANT_CONFIG:${badSetting}` };
  }
  if (!tenant || !env.TMS_API_KEY) {
    log.info("cron_skipped", { reason: "NO_TMS_KEY" });
    return { tenant: null, recovered, reminders, skipped: "NO_TMS_KEY" };
  }
  if (tried) {
    log.info("cron_skipped", { reason: "RECOVERY_RAN" });
    return { tenant, recovered, reminders, skipped: "RECOVERY_RAN" };
  }
  const background = await tmsClientForKey(env, env.TMS_API_KEY, "background", deps);
  const ingestor = new NdrIngestor(env.DB, { dataKeyB64: env.DATA_ENCRYPTION_KEY ?? "", identityHmacKeyB64: env.IDENTITY_HMAC_KEY ?? "" });
  const poller = new NdrPoller(env.DB, background, ingestor, clock);
  const report: ScheduledReport = { tenant, recovered, reminders };

  // Open feed (drives outreach), then closed reconciliation (lower priority).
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
