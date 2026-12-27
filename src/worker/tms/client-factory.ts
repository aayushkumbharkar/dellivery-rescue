/**
 * Builds TMS clients inside the Worker: the key is decrypted server-side from
 * tms_credentials, and every request goes through the TmsKeyGate DO for that
 * key (addressed by fingerprint). Nothing here logs or returns key material.
 */
import { createLogger } from "../../domain/logging/logger";
import { HttpTmsClient } from "../../tms/http-client";
import type { Priority } from "../../tms/rate-gate";
import { DEMO_TMS_KEY, deploymentTenantId } from "../config/tenants";
import { CredentialTenantConflictError, TmsCredentialStore, keyringFromEnv, MissingSecretError } from "../db/tms-credential-store";
import { demoTmsFetch } from "../demo/demo-tms";
import type { AppEnv } from "../env";
import { DurableRateGate, keyGateStub } from "./durable-rate-gate";

export interface ClientDeps {
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

/** Max time one invocation waits for a rate slot before deferring (per priority). */
export const MAX_GATE_WAIT_MS: Record<Priority, number> = { interactive: 15_000, background: 20_000 };

export function credentialStore(env: AppEnv): TmsCredentialStore {
  return new TmsCredentialStore(env.DB, keyringFromEnv(env), env.IDENTITY_HMAC_KEY);
}

export async function tmsClientForKey(env: AppEnv, apiKey: string, priority: Priority, deps: ClientDeps = {}): Promise<HttpTmsClient> {
  // The demo credential never leaves the Worker: no TMS address, no network fetch, so no shared budget either.
  if (apiKey === DEMO_TMS_KEY) {
    return new HttpTmsClient({ baseUrl: "https://demo-tms.invalid", apiKey, gate: { acquire: async () => ({ waitMs: 0 }), pause: async () => undefined }, priority, fetch: demoTmsFetch(env) });
  }
  if (!env.TMS_BASE_URL) throw new MissingSecretError("TMS_BASE_URL");
  if (!env.IDENTITY_HMAC_KEY) throw new MissingSecretError("IDENTITY_HMAC_KEY");
  const { stub } = await keyGateStub(env.TMS_KEY_GATE, env.IDENTITY_HMAC_KEY, apiKey);
  const gateOpts: { maxWaitMs: number; sleep?: (ms: number) => Promise<void> } = { maxWaitMs: MAX_GATE_WAIT_MS[priority] };
  if (deps.sleep) gateOpts.sleep = deps.sleep;
  return new HttpTmsClient({
    baseUrl: env.TMS_BASE_URL,
    apiKey,
    gate: new DurableRateGate(stub, gateOpts),
    priority,
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
    ...(deps.sleep ? { sleep: deps.sleep } : {}),
    logger: createLogger(undefined, { sensitiveValues: [apiKey], base: { component: "tms" } }),
  });
}

export async function tmsClientForTenant(env: AppEnv, tenantId: string, priority: Priority, deps: ClientDeps = {}): Promise<HttpTmsClient | null> {
  const key = await credentialStore(env).getKey(tenantId);
  return key ? tmsClientForKey(env, key, priority, deps) : null;
}

/** A required tenant setting is missing/invalid, or conflicts with stored data (names only). */
export class TenantConfigError extends Error {
  override readonly name = "TenantConfigError";
  constructor(readonly setting: string) {
    super(`tenant configuration problem: ${setting}`);
  }
}

/**
 * Creates the tenant row if absent. An existing row of a DIFFERENT kind is a
 * configuration conflict (e.g. EVAL_TENANT_ID naming a production tenant):
 * refused, never silently reused.
 */
export async function ensureTenant(db: D1Database, tenantId: string, kind: "production" | "evaluator", name: string, now: number, setting: string): Promise<void> {
  const read = () => db.prepare("SELECT kind FROM tenants WHERE id = ?").bind(tenantId).first<{ kind: string }>();
  let row = await read();
  if (!row) {
    await db.prepare("INSERT OR IGNORE INTO tenants (id, kind, name, created_at) VALUES (?, ?, ?, ?)").bind(tenantId, kind, name, now).run();
    row = await read(); // a concurrent caller may have created it
  }
  if (row?.kind !== kind) throw new TenantConfigError(setting);
}

/**
 * The deployment's own TMS tenant (R4). The tenant id is the CONFIGURED
 * TMS_TENANT_ID — never derived from the key — and the configured key is stored
 * encrypted and activated for that tenant. Rotating TMS_API_KEY therefore adds a
 * credential to the SAME tenant; cases, conversations and actions stay attached.
 * Returns null when no key is configured; throws TenantConfigError (by name) when
 * the tenant id is missing/invalid or the key is registered to another tenant.
 */
export async function ensureDeploymentTenant(env: AppEnv, now: number = Date.now()): Promise<string | null> {
  if (!env.TMS_API_KEY) return null;
  const tenantId = deploymentTenantId(env);
  if (!tenantId) throw new TenantConfigError("TMS_TENANT_ID");
  await ensureTenant(env.DB, tenantId, "production", "Deployment TMS tenant", now, "TMS_TENANT_ID");
  try {
    await credentialStore(env).put(tenantId, env.TMS_API_KEY, now, { activate: true });
  } catch (e) {
    if (e instanceof CredentialTenantConflictError) throw new TenantConfigError("TMS_API_KEY");
    throw e;
  }
  return tenantId;
}
