/**
 * Cron work (every 5 minutes): bounded NDR polling for the deployment tenant
 * and recovery of stale ledger claims. Everything is resumable from D1, so a
 * killed invocation loses nothing; each step is independent.
 */
import { ActionExecutor } from "../../domain/ledger/executor";
import { createLogger } from "../../domain/logging/logger";
import { systemClock, type Clock } from "../../domain/time/ist";
import { D1ActionLedger } from "../db/d1-action-ledger";
import type { AppEnv } from "../env";
import { NdrIngestor } from "../ingest/ndr-ingestor";
import { DEFAULT_POLLER_CONFIG, NdrPoller, type RunReport } from "../ingest/ndr-poller";
import { ensureDeploymentTenant, tmsClientForKey, type ClientDeps } from "../tms/client-factory";

export const STALE_RECOVERY_BATCH = 10;

export interface ScheduledReport {
  tenant: string | null;
  open?: RunReport["outcome"];
  closed?: RunReport["outcome"];
  recovered: number;
  skipped?: string;
}

export async function runScheduled(env: AppEnv, clock: Clock = systemClock, deps: ClientDeps = {}): Promise<ScheduledReport> {
  const log = createLogger(undefined, { base: { component: "cron" } });
  const tenant = await ensureDeploymentTenant(env, clock.now());
  if (!tenant || !env.TMS_API_KEY) {
    log.info("cron_skipped", { reason: "NO_TMS_KEY" });
    return { tenant: null, recovered: 0, skipped: "NO_TMS_KEY" };
  }
  const background = await tmsClientForKey(env, env.TMS_API_KEY, "background", deps);
  const ingestor = new NdrIngestor(env.DB, { dataKeyB64: env.DATA_ENCRYPTION_KEY ?? "", identityHmacKeyB64: env.IDENTITY_HMAC_KEY ?? "" });
  const poller = new NdrPoller(env.DB, background, ingestor, clock);
  const report: ScheduledReport = { tenant, recovered: 0 };

  // 1. Stale action recovery first: it finishes customer-visible work.
  try {
    const ledger = new D1ActionLedger(env.DB, env.DATA_ENCRYPTION_KEY ?? "");
    const exec = new ActionExecutor(background, ledger, clock);
    for (const a of await ledger.findStale(clock.now(), STALE_RECOVERY_BATCH)) {
      const r = await exec.recover(a.id);
      if (r.code !== "RECOVERY_NOT_CLAIMED") report.recovered++;
      log.info("action_recovered", { action_id: a.id, outcome: r.outcome, code: r.code ?? null });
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
