/**
 * The rows that make an operator, shared by the Worker (provisionOperator) and
 * scripts/provision-operator.mjs so both hash the same way. No imports: Node loads this file
 * directly (type stripping), and the HMAC function is passed in.
 */
export type OperatorRole = "ops_agent" | "ops_lead" | "admin";

export interface NewOperator {
  tenantId: string;
  email: string;
  displayName: string;
  role: OperatorRole;
  now: number;
  /** Set by the server for demo guests only (guest-rules.ts). */
  userId?: string;
}

export interface SqlStatement {
  sql: string;
  params: (string | number)[];
}

type HmacHex = (keyB64: string, message: string) => Promise<string>;

export const accessKeyMessage = (accessKey: string): string => `operator-key:v1|${accessKey}`;
const emailMessage = (tenantId: string, email: string): string => `operator-email:v1|${tenantId}|${email.trim().toLowerCase()}`;

const base64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

/** A new user id, a new access key (returned once, stored only hashed) and the two INSERTs. */
export async function operatorRecords(hmac: HmacHex, identityHmacKeyB64: string, o: NewOperator): Promise<{ userId: string; accessKey: string; statements: SqlStatement[] }> {
  const userId = o.userId ?? `usr_${crypto.randomUUID().replaceAll("-", "")}`;
  const accessKey = `drk_${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
  return {
    userId,
    accessKey,
    statements: [
      {
        sql: "INSERT INTO users (id, tenant_id, email_hmac, display_name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        params: [userId, o.tenantId, await hmac(identityHmacKeyB64, emailMessage(o.tenantId, o.email)), o.displayName, o.role, o.now],
      },
      {
        sql: "INSERT INTO operator_credentials (user_id, tenant_id, access_key_hash, created_at) VALUES (?, ?, ?, ?)",
        params: [userId, o.tenantId, await hmac(identityHmacKeyB64, accessKeyMessage(accessKey)), o.now],
      },
    ],
  };
}

/** The statement with its values as SQL literals, for `wrangler d1 execute`, which takes no parameters. */
export function inlineSql(s: SqlStatement): string {
  let i = 0;
  return s.sql.replaceAll("?", () => {
    const v = s.params[i++]!;
    return typeof v === "number" ? String(v) : `'${v.replaceAll("'", "''")}'`;
  });
}
