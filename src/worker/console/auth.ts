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
import { ACCESS_KEY_RE, b64url, type SessionClaims } from "./session";

export * from "./session";

const normalizeEmail = (e: string) => e.trim().toLowerCase();

export type OperatorRole = "ops_agent" | "ops_lead" | "admin";

export interface Operator {
  id: string;
  tenantId: string;
  role: OperatorRole;
  displayName: string;
  tenantKind: "production" | "evaluator";
}

export const accessKeyHash = (identityHmacKeyB64: string, accessKey: string) => hmacSha256Hex(identityHmacKeyB64, `operator-key:v1|${accessKey}`);

/** Creates an operator in an EXISTING tenant and returns the access key once. It is never stored. */
export async function provisionOperator(
  db: D1Database,
  identityHmacKeyB64: string,
  o: { tenantId: string; email: string; displayName: string; role: OperatorRole; now: number },
): Promise<{ userId: string; accessKey: string }> {
  const userId = `usr_${crypto.randomUUID().replaceAll("-", "")}`;
  const accessKey = `drk_${b64url(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))}`;
  const emailHmac = await hmacSha256Hex(identityHmacKeyB64, `operator-email:v1|${o.tenantId}|${normalizeEmail(o.email)}`);
  await db.batch([
    db.prepare("INSERT INTO users (id, tenant_id, email_hmac, display_name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(userId, o.tenantId, emailHmac, o.displayName, o.role, o.now),
    db.prepare("INSERT INTO operator_credentials (user_id, tenant_id, access_key_hash, created_at) VALUES (?, ?, ?, ?)").bind(userId, o.tenantId, await accessKeyHash(identityHmacKeyB64, accessKey), o.now),
  ]);
  return { userId, accessKey };
}

interface UserRow {
  id: string;
  tenant_id: string;
  role: OperatorRole;
  display_name: string;
  session_epoch: number;
  kind: "production" | "evaluator";
}

const USER_SQL = `SELECT u.id, u.tenant_id, u.role, u.display_name, c.session_epoch, t.kind
  FROM operator_credentials c JOIN users u ON u.tenant_id = c.tenant_id AND u.id = c.user_id JOIN tenants t ON t.id = u.tenant_id
  WHERE u.disabled_at IS NULL`;

const toOperator = (r: UserRow): Operator => ({ id: r.id, tenantId: r.tenant_id, role: r.role, displayName: r.display_name, tenantKind: r.kind });

export async function operatorByAccessKey(db: D1Database, identityHmacKeyB64: string, accessKey: string): Promise<{ operator: Operator; epoch: number } | null> {
  if (!ACCESS_KEY_RE.test(accessKey)) return null;
  const r = await db.prepare(`${USER_SQL} AND c.access_key_hash = ?`).bind(await accessKeyHash(identityHmacKeyB64, accessKey)).first<UserRow>();
  return r ? { operator: toOperator(r), epoch: r.session_epoch } : null;
}

export async function operatorForSession(db: D1Database, s: SessionClaims): Promise<Operator | null> {
  const r = await db.prepare(`${USER_SQL} AND u.tenant_id = ? AND u.id = ?`).bind(s.tenantId, s.userId).first<UserRow>();
  return r && r.session_epoch === s.epoch ? toOperator(r) : null;
}

export async function revokeSessions(db: D1Database, op: Operator): Promise<void> {
  await db.prepare("UPDATE operator_credentials SET session_epoch = session_epoch + 1 WHERE tenant_id = ? AND user_id = ?").bind(op.tenantId, op.id).run();
}
