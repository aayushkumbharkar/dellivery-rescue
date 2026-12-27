/** A production tenant whose cron can be run, and ledger rows left in flight by a Worker that died. Synthetic data only. */
import { env } from "cloudflare:workers";
import { encryptField } from "../../../src/domain/privacy/crypto";
import type { TmsNdrEvent } from "../../../src/shared/contracts/tms";
import { NdrIngestor } from "../../../src/worker/ingest/ndr-ingestor";
import { runScheduled } from "../../../src/worker/jobs/scheduled";
import { ensureTenant } from "../../../src/worker/tms/client-factory";
import { consoleRig } from "./console-rig";
import { WED_10_IST } from "./eval-rig";

const MIN = 60_000;
const one = async <T>(sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).first<T>())!;

export const BODY = { date: "2026-12-24", slot: "evening", note: "x" };
export async function productionRig() {
  const tenant = `tnt_rec_${crypto.randomUUID().slice(0, 8)}`;
  await ensureTenant(env.DB, tenant, "production", "Synthetic", WED_10_IST, "TMS_TENANT_ID");
  const r = await consoleRig({ tenant, kind: "production", role: "ops_lead" });
  await env.DB.prepare("UPDATE shipment_actions SET lease_until = NULL WHERE lease_until IS NOT NULL").run(); // other suites' rows
  const cron = (fetchHook: typeof fetch = r.api.fetch) => runScheduled({ ...r.e, TMS_API_KEY: r.key, TMS_TENANT_ID: tenant }, r.clock, { fetch: fetchHook, sleep: async () => undefined });
  const added = async (over: Partial<TmsNdrEvent> = {}) => {
    const n = r.api.addNdr(r.ndr(over));
    await new NdrIngestor(env.DB, { dataKeyB64: r.e.DATA_ENCRYPTION_KEY!, identityHmacKeyB64: r.e.IDENTITY_HMAC_KEY! }).ingest(tenant, [n], "poll", "open", r.clock.now());
    const k = await one<{ id: string; shipment_id: string }>("SELECT id, shipment_id FROM ndr_cases WHERE tenant_id = ? AND ndr_id = ?", tenant, n.ndr_id);
    return { awb: n.awb, caseId: k.id, shipmentId: k.shipment_id };
  };
  return { ...r, cron, added };
}
/** The Worker died mid-write: the ledger row is still in flight and its lease expired `ago` ms ago. */
export async function stale(tenant: string, k: { awb: string; caseId: string; shipmentId: string }, now: number, ago = MIN): Promise<string> {
  const id = `act_stale_${crypto.randomUUID()}`;
  await env.DB.prepare(
    `INSERT INTO shipment_actions (id, tenant_id, shipment_id, case_id, awb, action_type, action_version, idempotency_key, payload_hash, payload_ct, status, attempts, created_by, created_at, updated_at, lease_until)
     VALUES (?1, ?2, ?3, ?4, ?5, 'reattempt', 1, 'dr1-' || ?1, ?6, ?7, 'in_flight', 1, 'agent', ?8, ?8, ?8)`,
  ).bind(id, tenant, k.shipmentId, k.caseId, k.awb, "b".repeat(64), await encryptField(env.DATA_ENCRYPTION_KEY!, JSON.stringify(BODY), `shipment_action:v1:${tenant}:${id}`), now - ago).run();
  return id;
}
