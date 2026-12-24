/**
 * Builds TMS clients inside the Worker: the key is decrypted server-side from
 * tms_credentials, and every request goes through the TmsKeyGate DO for that
 * key (addressed by fingerprint). Nothing here logs or returns key material.
 */
import { createLogger } from "../../domain/logging/logger";
import { HttpTmsClient } from "../../tms/http-client";
import type { Priority } from "../../tms/rate-gate";
import { TmsCredentialStore, keyringFromEnv, MissingSecretError } from "../db/tms-credential-store";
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

/**
 * The deployment's own TMS tenant, derived from the configured TMS_API_KEY:
 * a deterministic tenant id (from the key fingerprint) and the key stored
 * encrypted. Returns null when no key is configured.
 */
export async function ensureDeploymentTenant(env: AppEnv, now: number = Date.now()): Promise<string | null> {
  if (!env.TMS_API_KEY) return null;
  const store = credentialStore(env);
  const existing = await store.findTenantByKey(env.TMS_API_KEY);
  if (existing) return existing.tenantId;
  const fp = await store.fingerprint(env.TMS_API_KEY);
  const tenantId = `tnt_${fp.slice(0, 24)}`;
  await env.DB.prepare("INSERT OR IGNORE INTO tenants (id, kind, name, created_at) VALUES (?, 'production', 'Deployment TMS tenant', ?)").bind(tenantId, now).run();
  await store.put(tenantId, env.TMS_API_KEY, now);
  return tenantId;
}
