/**
 * Fenced conversation commits (Stage 3 review fix B).
 *
 * A turn (or timer) commits as ONE D1 batch, which D1 runs as a single transaction.
 * Its first statement is the fenced head update on `conversations`:
 *
 *   ... SET ..., version = version + 1
 *   WHERE tenant_id = ? AND id = ? AND version = <read version>
 *     AND lease_owner = <owner> AND lease_fence = <fence> AND lease_expires_at > <wall now>
 *
 * Every other statement in the batch carries `EXISTS (<conversation row now at version + 1
 * with the same owner and fence>)`. If the head did not apply (lease expired, superseded by
 * a newer turn, fenced off by a takeover, or the version moved), the guard is false for
 * every statement, so the batch writes NOTHING: no orphan message, timeline event, job or
 * case change without its state transition.
 */
export interface CommitGuard {
  tenantId: string;
  conversationId: string;
  /** The version the head update produces (read version + 1). */
  version: number;
  owner: string;
  fence: number;
}

export const GUARD_SQL =
  "EXISTS (SELECT 1 FROM conversations WHERE tenant_id = ? AND id = ? AND version = ? AND lease_owner = ? AND lease_fence = ?)";

export function guardBinds(g: CommitGuard): [string, string, number, string, number] {
  return [g.tenantId, g.conversationId, g.version, g.owner, g.fence];
}

/** Any other condition a statement of a batch can carry. */
export interface SqlCondition {
  sql: string;
  binds: unknown[];
}

/** An UPDATE that applies only inside a committed fenced batch (or under another condition): appends `AND EXISTS(...)`. */
export function guardedUpdate(db: D1Database, sql: string, binds: unknown[], g: CommitGuard | SqlCondition | undefined): D1PreparedStatement {
  if (!g) return db.prepare(sql).bind(...binds);
  if ("sql" in g) return db.prepare(`${sql} AND ${g.sql}`).bind(...binds, ...g.binds);
  return db.prepare(`${sql} AND ${GUARD_SQL}`).bind(...binds, ...guardBinds(g));
}
