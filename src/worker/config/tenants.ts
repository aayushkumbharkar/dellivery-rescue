/**
 * Explicit tenant identity (R4). Tenant ids are CONFIGURATION, never derived
 * from a TMS key or its fingerprint, so rotating a key cannot change a tenant
 * or orphan its data. The fingerprint identifies a key only (credential lookup,
 * rate-limit DO).
 *
 *  - TMS_TENANT_ID: the deployment's production tenant; required whenever a
 *    TMS_API_KEY is configured (polling, webhooks).
 *  - EVAL_TENANT_ID: the evaluator tenant (kind 'evaluator'); required whenever
 *    EVAL_API_ENABLED=true. Every key supplied to the evaluator API is
 *    associated with this tenant explicitly (tms_credentials.tenant_id).
 *
 * Missing or invalid values are reported by NAME and are never defaulted.
 */
export const TENANT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{2,63}$/;

/** The public demo's own tenant. It can never be configured as the production or evaluator tenant. */
export const DEMO_TENANT_ID = "dellivery-demo";
/** Not a secret: it opens nothing but the simulated TMS (demo/demo-tms.ts), and only the demo tenant may hold it. */
export const DEMO_TMS_KEY = "demo_simulated_tms";
/** The demo tenant uses the simulator's key and no other; no other tenant uses it. */
export const keyFitsTenant = (tenantId: string, apiKey: string): boolean => (tenantId === DEMO_TENANT_ID) === (apiKey === DEMO_TMS_KEY);

export interface TenantEnv {
  EVAL_API_ENABLED?: string;
  TMS_API_KEY?: string;
  TMS_TENANT_ID?: string;
  EVAL_TENANT_ID?: string;
}

const valid = (v: string | undefined): v is string => typeof v === "string" && TENANT_ID_RE.test(v) && v !== DEMO_TENANT_ID;

/** Names (never values) of tenant settings that are missing or invalid. */
export function tenantConfigProblems(env: TenantEnv): string[] {
  const problems: string[] = [];
  const keyConfigured = typeof env.TMS_API_KEY === "string" && env.TMS_API_KEY.length > 0;
  if ((keyConfigured || env.TMS_TENANT_ID !== undefined) && !valid(env.TMS_TENANT_ID)) problems.push("TMS_TENANT_ID");
  if (env.EVAL_API_ENABLED === "true") {
    if (!valid(env.EVAL_TENANT_ID) || (valid(env.TMS_TENANT_ID) && env.EVAL_TENANT_ID === env.TMS_TENANT_ID)) problems.push("EVAL_TENANT_ID");
  }
  return problems;
}

/** The configured production tenant, or null when absent/invalid (callers fail closed). */
export function deploymentTenantId(env: TenantEnv): string | null {
  return valid(env.TMS_TENANT_ID) ? env.TMS_TENANT_ID : null;
}

/** The configured evaluator tenant, or null when absent/invalid/equal to the production tenant. */
export function evalTenantId(env: TenantEnv): string | null {
  if (!valid(env.EVAL_TENANT_ID)) return null;
  if (valid(env.TMS_TENANT_ID) && env.EVAL_TENANT_ID === env.TMS_TENANT_ID) return null;
  return env.EVAL_TENANT_ID;
}
