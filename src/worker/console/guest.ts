/**
 * Guest mode of the Ops console (public demo): a temporary `ops_agent` of the demo tenant, created without a
 * key. Nothing about it comes from the request. The access key every operator row needs is random and discarded.
 */
import { DEMO_TENANT_ID } from "../config/tenants";
import { releaseConversation, type ServiceDeps } from "../conversations/service";
import { auditStmt } from "../db/console-repo";
import type { ConversationRow } from "../db/conversation-repo";
import type { AppEnv } from "../env";
import { safeToRepeat } from "../db/read-retry";
import { ensureTenant } from "../tms/client-factory";
import { GUEST_ACTIVE, GUEST_MARK_SQL, provisionOperator, type Operator } from "./auth";
import { admitGuestChange, type Permit } from "./guest-limits";
import { GUEST_TTL_MS, guestCutoff, guestIdAt, isGuestId, newGuestId } from "./guest-rules";

export async function createGuest(env: AppEnv, now: number): Promise<Operator> {
  await ensureTenant(env.DB, DEMO_TENANT_ID, "evaluator", "Demo (synthetic)", now, "DEMO_TENANT_ID");
  const id = newGuestId(now);
  const guest = { tenantId: DEMO_TENANT_ID, displayName: "Demo guest", role: "ops_agent" as const };
  await provisionOperator(env.DB, env.IDENTITY_HMAC_KEY!, { ...guest, userId: id, email: `${id}@demo.invalid`, now });
  return { id, ...guest, tenantKind: "evaluator" };
}

/**
 * Charges a guest for one change, and before a guest's first one records that they changed something. From then
 * on the timeline or audit may name them, so their record is kept (see purgeUnusedGuests).
 */
export async function admitGuest(env: AppEnv, guest: Operator, now: number): Promise<Permit> {
  const permit = await admitGuestChange(env, guest.id, now);
  if (guest.marked) return permit;
  const mark = auditStmt(
    env.DB,
    { tenantId: DEMO_TENANT_ID, actorId: guest.id, action: GUEST_ACTIVE, targetType: "operator", targetId: guest.id, detail: {}, at: now },
    { sql: `NOT EXISTS (${GUEST_MARK_SQL})`, binds: [DEMO_TENANT_ID, GUEST_ACTIVE, guest.id] },
  );
  await safeToRepeat(() => mark.run()).catch(async (e: unknown) => {
    await permit.refund();
    throw e;
  });
  return permit;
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

const PURGE_BATCH = 50;
const PURGE_AFTER_MS = GUEST_TTL_MS + 60 * 60_000;
/** Older ones have been looked at many times; this keeps the scan small. */
const PURGE_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Cron: deletes expired guests who never changed anything, so nothing refers to them. Ids start with the creation
 * time, so this reads one id range. The foreign key on takeovers would refuse the whole batch if that were ever wrong.
 */
export async function purgeUnusedGuests(env: AppEnv, now: number): Promise<number> {
  const until = now - PURGE_AFTER_MS;
  const { results } = await env.DB.prepare(
    `SELECT u.id FROM users u WHERE u.tenant_id = ?1 AND u.id >= ?2 AND u.id < ?3 AND u.created_at <= ?4
       AND NOT EXISTS (SELECT 1 FROM audit_events a WHERE a.tenant_id = ?1 AND a.action = ?5 AND a.target_id = u.id) LIMIT ?6`,
  )
    .bind(DEMO_TENANT_ID, guestIdAt(until - PURGE_WINDOW_MS), guestIdAt(until), until, GUEST_ACTIVE, PURGE_BATCH)
    .all<{ id: string }>();
  if (results.length === 0) return 0;
  const ids = JSON.stringify(results.map((r) => r.id));
  await env.DB.batch([
    env.DB.prepare("DELETE FROM operator_credentials WHERE tenant_id = ? AND user_id IN (SELECT value FROM json_each(?))").bind(DEMO_TENANT_ID, ids),
    env.DB.prepare("DELETE FROM users WHERE tenant_id = ? AND id IN (SELECT value FROM json_each(?))").bind(DEMO_TENANT_ID, ids),
  ]);
  return results.length;
}
