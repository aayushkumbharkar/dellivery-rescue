/**
 * Guest mode of the Ops console (public demo): a temporary `ops_agent` of the demo tenant, created without a
 * key. Nothing about it comes from the request. The access key every operator row needs is random and discarded.
 */
import { hmacSha256Hex } from "../../domain/privacy/crypto";
import { DEMO_TENANT_ID } from "../config/tenants";
import { releaseConversation, type ServiceDeps } from "../conversations/service";
import type { ConversationRow } from "../db/conversation-repo";
import type { AppEnv } from "../env";
import { ensureTenant } from "../tms/client-factory";
import { provisionOperator, type Operator } from "./auth";
import { guestCutoff, isGuestId, networkOf, newGuestId } from "./guest-rules";

/** [ASSUMPTION] Enough for a group of reviewers behind one address, and within the Free plan. */
export const GUEST_LIMITS = {
  sessionsPerNetwork: { limit: 10, windowMs: 60 * 60_000 },
  sessionsOverall: { limit: 200, windowMs: 60 * 60_000 },
  actionsPerGuest: { limit: 30, windowMs: 60_000 },
  actionsOverall: { limit: 600, windowMs: 10 * 60_000 },
} as const;

/** Seconds to wait, or null when allowed. "unavailable" when there is no limiter: callers refuse. */
export type LimitResult = number | null | "unavailable";

async function takeAll(env: AppEnv, now: number, checks: [name: string, rule: { limit: number; windowMs: number }][]): Promise<LimitResult> {
  if (!env.GUEST_LIMITER) return "unavailable";
  for (const [name, { limit, windowMs }] of checks) {
    const wait = await env.GUEST_LIMITER.get(env.GUEST_LIMITER.idFromName(name)).take(limit, windowMs, now);
    if (wait !== null) return wait;
  }
  return null;
}

/** The address is used only as a keyed hash that names a counter; it is neither stored nor logged. */
export async function limitGuestSessions(env: AppEnv, ip: string | undefined, now: number): Promise<LimitResult> {
  const network = await hmacSha256Hex(env.IDENTITY_HMAC_KEY!, `guest-network:v1|${networkOf(ip ?? "unknown")}`);
  return takeAll(env, now, [[`sessions:${network}`, GUEST_LIMITS.sessionsPerNetwork], ["sessions:all", GUEST_LIMITS.sessionsOverall]]);
}

export const limitGuestActions = (env: AppEnv, guestId: string, now: number): Promise<LimitResult> =>
  takeAll(env, now, [[`actions:${guestId}`, GUEST_LIMITS.actionsPerGuest], ["actions:all", GUEST_LIMITS.actionsOverall]]);

export async function createGuest(env: AppEnv, now: number): Promise<Operator> {
  await ensureTenant(env.DB, DEMO_TENANT_ID, "evaluator", "Demo (synthetic)", now, "DEMO_TENANT_ID");
  const id = newGuestId();
  const guest = { tenantId: DEMO_TENANT_ID, displayName: "Demo guest", role: "ops_agent" as const };
  await provisionOperator(env.DB, env.IDENTITY_HMAC_KEY!, { ...guest, userId: id, email: `${id}@demo.invalid`, now });
  return { id, ...guest, tenantKind: "evaluator" };
}

/** Signed out, expired, or the demo is off. Binds: cutoff. */
const GONE_SQL = "(c.session_epoch > 0 OR u.disabled_at IS NOT NULL OR u.created_at <= ?)";

/** Frees a demo conversation whose guest is gone, through the normal release. False when its holder is still there. */
export async function releaseIfGuestGone(env: AppEnv, deps: ServiceDeps, conv: ConversationRow | null): Promise<boolean> {
  const holder = conv?.takeover_operator_id;
  if (!conv || conv.tenant_id !== DEMO_TENANT_ID || !holder || !isGuestId(holder)) return false;
  const gone = await env.DB.prepare(`SELECT 1 AS hit FROM users u JOIN operator_credentials c ON c.tenant_id = u.tenant_id AND c.user_id = u.id WHERE u.tenant_id = ? AND u.id = ? AND ${GONE_SQL}`)
    .bind(DEMO_TENANT_ID, holder, guestCutoff(env, deps.clock.now()))
    .first();
  return gone ? releaseConversation(env, deps, DEMO_TENANT_ID, conv.id, holder) : false;
}

/** Each release takes about four queries (D1 Free: 50 per invocation). */
const SWEEP_BATCH = 2;

/** Cron: an abandoned conversation goes back to the agent even if nobody opens it again. */
export async function sweepGuestTakeovers(env: AppEnv, deps: ServiceDeps): Promise<number> {
  const { results } = await env.DB.prepare(
    `SELECT v.id, u.id AS holder FROM conversations v
       JOIN users u ON u.tenant_id = v.tenant_id AND u.id = v.takeover_operator_id
       JOIN operator_credentials c ON c.tenant_id = u.tenant_id AND c.user_id = u.id
     WHERE v.tenant_id = ? AND v.state = 'human_takeover' AND substr(u.id, 1, 4) = 'gst_' AND ${GONE_SQL}
     ORDER BY v.takeover_at LIMIT ?`,
  )
    .bind(DEMO_TENANT_ID, guestCutoff(env, deps.clock.now()), SWEEP_BATCH)
    .all<{ id: string; holder: string }>();
  let n = 0;
  for (const r of results) if (await releaseConversation(env, deps, DEMO_TENANT_ID, r.id, r.holder)) n++;
  return n;
}
