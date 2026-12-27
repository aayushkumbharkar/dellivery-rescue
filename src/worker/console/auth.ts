/**
 * Operator authentication (M5.6), sized for Workers Free.
 *
 *  - An operator signs in with a random 256-bit access key. It has too much entropy to guess, so a
 *    single keyed HMAC (not a slow password hash, which would not fit the Free CPU limit) is stored.
 *  - A session is an HMAC-signed, expiring token in an HttpOnly cookie. Every request reloads the
 *    user from D1: tenant and role come from the database, disabled users and logged-out sessions
 *    (session_epoch) are refused.
 */
import { hmacSha256Hex } from "../../domain/privacy/crypto";
import type { AppEnv } from "../env";
import { accessKeyMessage, operatorRecords, type NewOperator, type OperatorRole } from "./provisioning";
import { guestMayAct, isGuestId } from "./guest-rules";
import { ACCESS_KEY_RE, type SessionClaims } from "./session";

export * from "./session";

export type { OperatorRole };

export interface Operator {
  id: string;
  tenantId: string;
  role: OperatorRole;
  displayName: string;
  tenantKind: "production" | "evaluator";
  /** A guest whose first change is already on record (GUEST_ACTIVE). Never sent to the browser. */
  marked?: true;
}
/** The audit row that says a guest changed something, so their record must stay. */
export const GUEST_ACTIVE = "console.guest_active";
export const GUEST_MARK_SQL = "SELECT 1 AS hit FROM audit_events WHERE tenant_id = ? AND action = ? AND target_id = ? LIMIT 1";

export const accessKeyHash = (identityHmacKeyB64: string, accessKey: string) => hmacSha256Hex(identityHmacKeyB64, accessKeyMessage(accessKey));

/** Creates an operator in an EXISTING tenant and returns the access key once. It is never stored. */
export async function provisionOperator(db: D1Database, identityHmacKeyB64: string, o: NewOperator): Promise<{ userId: string; accessKey: string }> {
  const made = await operatorRecords(hmacSha256Hex, identityHmacKeyB64, o);
  await db.batch(made.statements.map((s) => db.prepare(s.sql).bind(...s.params)));
  return { userId: made.userId, accessKey: made.accessKey };
}

interface UserRow {
  id: string;
  tenant_id: string;
  role: OperatorRole;
  display_name: string;
  created_at: number;
  session_epoch: number;
  kind: "production" | "evaluator";
}

const USER_SQL = `SELECT u.id, u.tenant_id, u.role, u.display_name, u.created_at, c.session_epoch, t.kind
  FROM operator_credentials c JOIN users u ON u.tenant_id = c.tenant_id AND u.id = c.user_id JOIN tenants t ON t.id = u.tenant_id
  WHERE u.disabled_at IS NULL`;

const toOperator = (r: UserRow): Operator => ({ id: r.id, tenantId: r.tenant_id, role: r.role, displayName: r.display_name, tenantKind: r.kind });

export async function operatorByAccessKey(db: D1Database, identityHmacKeyB64: string, accessKey: string): Promise<{ operator: Operator; epoch: number } | null> {
  if (!ACCESS_KEY_RE.test(accessKey)) return null;
  const r = await db.prepare(`${USER_SQL} AND c.access_key_hash = ?`).bind(await accessKeyHash(identityHmacKeyB64, accessKey)).first<UserRow>();
  // A guest never signs in with a key.
  return r && !isGuestId(r.id) ? { operator: toOperator(r), epoch: r.session_epoch } : null;
}

export async function operatorForSession(env: Pick<AppEnv, "DB" | "DEMO_ENABLED">, s: SessionClaims, now: number): Promise<Operator | null> {
  const [r, marked] = await Promise.all([
    env.DB.prepare(`${USER_SQL} AND u.tenant_id = ? AND u.id = ?`).bind(s.tenantId, s.userId).first<UserRow>(),
    isGuestId(s.userId) ? env.DB.prepare(GUEST_MARK_SQL).bind(s.tenantId, GUEST_ACTIVE, s.userId).first() : null,
  ]);
  if (!r || r.session_epoch !== s.epoch) return null;
  if (isGuestId(r.id) && !guestMayAct(env, { tenantId: r.tenant_id, role: r.role, createdAt: r.created_at }, now)) return null;
  return { ...toOperator(r), ...(marked ? { marked: true } : {}) };
}

export async function revokeSessions(db: D1Database, op: Operator): Promise<void> {
  await db.prepare("UPDATE operator_credentials SET session_epoch = session_epoch + 1 WHERE tenant_id = ? AND user_id = ?").bind(op.tenantId, op.id).run();
}
