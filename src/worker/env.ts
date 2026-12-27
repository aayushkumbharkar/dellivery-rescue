/** Worker bindings. Secrets are optional at the type level so /api/ready can report missing ones by NAME. */
import { tenantConfigProblems } from "./config/tenants";
import type { ConversationActor } from "./durable/conversation-actor";
import type { GuestLimiter } from "./durable/guest-limiter";
import type { TmsKeyGate } from "./durable/tms-key-gate";
import type { DemoTms } from "./demo/demo-tms";

export interface AppEnv {
  DB: D1Database;
  ASSETS?: Fetcher;
  TMS_KEY_GATE: DurableObjectNamespace<TmsKeyGate>;
  CONVERSATION_ACTOR: DurableObjectNamespace<ConversationActor>;
  /** Simulated TMS of the public demo tenant (demo/demo-tms.ts). */
  DEMO_TMS?: DurableObjectNamespace<DemoTms>;
  /** Counters for the demo console's guests (durable/guest-limiter.ts). Without it there are no guests. */
  GUEST_LIMITER?: DurableObjectNamespace<GuestLimiter>;
  /** "true" opens POST /api/demo/chats and POST /api/console/guest (both in the demo tenant only). */
  DEMO_ENABLED?: string;
  /** Workers AI binding (LLM_PROVIDER=cloudflare-workers-ai). No credential: the binding authenticates. */
  AI?: Ai;

  APP_ENV: string;
  EVAL_API_ENABLED: string;
  LLM_PROVIDER: string;
  LLM_MODEL: string;
  TMS_BASE_URL: string;
  TMS_RATE_LIMIT_PER_MINUTE: string;

  TMS_API_KEY?: string;
  /** R4: explicit production tenant id (required with TMS_API_KEY; never derived from the key). */
  TMS_TENANT_ID?: string;
  /** R4: explicit evaluator tenant id (required with EVAL_API_ENABLED=true). */
  EVAL_TENANT_ID?: string;
  DATA_ENCRYPTION_KEY?: string;
  CREDENTIAL_ENCRYPTION_KEY?: string;
  /** Integer >= 1; defaults to 1. Set with CREDENTIAL_ENCRYPTION_KEY_PREVIOUS while rotating. */
  CREDENTIAL_KEY_VERSION?: string;
  CREDENTIAL_ENCRYPTION_KEY_PREVIOUS?: string;
  IDENTITY_HMAC_KEY?: string;
  CHAT_LINK_SECRET?: string;
  /** base64 32 bytes; derives per-tenant webhook path tokens. Optional until webhooks are registered. */
  WEBHOOK_SECRET?: string;
  /** base64 32 bytes; signs Ops console sessions. Without it the console answers 503. */
  OPERATOR_SESSION_SECRET?: string;
}

export const REQUIRED_KEY_SECRETS = ["DATA_ENCRYPTION_KEY", "CREDENTIAL_ENCRYPTION_KEY", "IDENTITY_HMAC_KEY", "CHAT_LINK_SECRET"] as const;

/** The evaluator API exists only when explicitly enabled (exact string "true"). */
export function evalApiEnabled(env: Pick<AppEnv, "EVAL_API_ENABLED">): boolean {
  return env.EVAL_API_ENABLED === "true";
}

export function isBase64Key32(v: string | undefined): boolean {
  if (!v) return false;
  try {
    return atob(v).length === 32;
  } catch {
    return false;
  }
}

/** Names (never values) of secrets that are missing or malformed. */
export function configProblems(env: AppEnv): string[] {
  const problems: string[] = REQUIRED_KEY_SECRETS.filter((k) => !isBase64Key32(env[k]));
  if (env.LLM_PROVIDER === "cloudflare-workers-ai" && !env.AI) problems.push("AI");
  if (env.LLM_PROVIDER !== "mock" && env.LLM_PROVIDER !== "cloudflare-workers-ai") problems.push("LLM_PROVIDER");
  // Console-only: absent disables the console (503) without taking the evaluator API down.
  if (env.OPERATOR_SESSION_SECRET && !isBase64Key32(env.OPERATOR_SESSION_SECRET)) problems.push("OPERATOR_SESSION_SECRET");
  // R4: explicit tenant identity; readiness fails rather than defaulting a tenant.
  problems.push(...tenantConfigProblems(env));
  return problems;
}
