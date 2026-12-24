/**
 * D1-backed ActionLedger. The database, not this process, decides every race:
 *  - create() is ONE INSERT; uniqueness indexes and triggers (migrations 0001 +
 *    0002) reject a losing claimant atomically across isolates;
 *  - claimStale() is ONE conditional UPDATE (expired lease) with RETURNING;
 *  - the key -> payload_hash binding is immutable (trigger) and checked before
 *    any TMS call.
 *
 * SQLite reports a partial-unique-index violation by COLUMN list, and three
 * indexes share (tenant_id, shipment_id). After a rejected INSERT we therefore
 * re-read to name the reason; the decision itself was already made by D1.
 *
 * payload_ct holds the canonical request body as AES-GCM ciphertext (it can
 * contain an address), with AAD bound to tenant + action id.
 */
import { decryptField, encryptField } from "../../domain/privacy/crypto";
import { IdempotencyConflictError } from "../../domain/ledger/idempotency";
import {
  ACTIVE_REATTEMPT_STATUSES,
  IN_FLIGHT_STATUSES,
  LedgerConstraintError,
  type ActionLedger,
  type ActionPatch,
  type ActionRecord,
  type AttemptMeta,
  type NewAction,
  type VerificationEvidence,
} from "../../domain/ledger/ledger";
import type { LocalShipmentState } from "../../domain/policy/action-guards";
import type { ActionStatus, ActionType, ShipmentAction } from "../../shared/contracts/domain";

interface Row {
  id: string;
  tenant_id: string;
  shipment_id: string;
  case_id: string | null;
  awb: string;
  action_type: ActionType;
  action_version: number;
  idempotency_key: string;
  payload_hash: string;
  payload_ct: string | null;
  status: ActionStatus;
  attempts: number;
  last_error_code: string | null;
  created_by: ShipmentAction["createdBy"];
  created_at: number;
  updated_at: number;
  lease_until: number | null;
  consumed_at: number | null;
  attempts_json: string;
  verification_json: string | null;
  review_reason: string | null;
}

const COLS = `id, tenant_id, shipment_id, case_id, awb, action_type, action_version, idempotency_key, payload_hash, payload_ct,
  status, attempts, last_error_code, created_by, created_at, updated_at, lease_until, consumed_at, attempts_json, verification_json, review_reason`;

const inList = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(", ");

function newId(): string {
  return `act_${crypto.randomUUID().replaceAll("-", "")}`;
}

function payloadAad(tenantId: string, id: string): string {
  return `shipment_action:v1:${tenantId}:${id}`;
}

function errText(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 3 && cur instanceof Error; i++) {
    parts.push(cur.message);
    cur = (cur as { cause?: unknown }).cause;
  }
  return parts.join(" | ");
}

export class D1ActionLedger implements ActionLedger {
  constructor(
    private readonly db: D1Database,
    private readonly dataKeyB64: string,
  ) {
    if (!dataKeyB64) throw new Error("DATA_ENCRYPTION_KEY is not configured");
  }

  private async toRecord(r: Row): Promise<ActionRecord> {
    const payload = r.payload_ct ? (JSON.parse(await decryptField(this.dataKeyB64, r.payload_ct, payloadAad(r.tenant_id, r.id))) as Record<string, unknown>) : {};
    return {
      id: r.id,
      tenantId: r.tenant_id,
      shipmentId: r.shipment_id,
      awb: r.awb,
      caseId: r.case_id,
      actionType: r.action_type,
      actionVersion: r.action_version,
      idempotencyKey: r.idempotency_key,
      payloadHash: r.payload_hash,
      status: r.status,
      attempts: r.attempts,
      lastErrorCode: r.last_error_code,
      createdBy: r.created_by,
      payload,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      leaseUntil: r.lease_until,
      consumedAt: r.consumed_at,
      attemptsMeta: JSON.parse(r.attempts_json) as AttemptMeta[],
      verification: r.verification_json ? (JSON.parse(r.verification_json) as VerificationEvidence) : null,
      reviewReason: r.review_reason,
    };
  }

  async localState(tenantId: string, shipmentId: string, excludeActionId?: string): Promise<LocalShipmentState> {
    const ex = excludeActionId ?? "";
    const row = await this.db
      .prepare(
        `SELECT
           EXISTS (SELECT 1 FROM shipment_actions WHERE tenant_id = ?1 AND shipment_id = ?2 AND id <> ?3 AND action_type = 'rto' AND status = 'verified')
             OR EXISTS (SELECT 1 FROM shipments WHERE tenant_id = ?1 AND id = ?2 AND rto_verified_at IS NOT NULL) AS rto,
           EXISTS (SELECT 1 FROM shipment_actions WHERE tenant_id = ?1 AND shipment_id = ?2 AND id <> ?3 AND action_type = 'opt_out' AND status = 'verified') AS opt,
           EXISTS (SELECT 1 FROM shipment_actions WHERE tenant_id = ?1 AND shipment_id = ?2 AND id <> ?3 AND action_type = 'reattempt'
                   AND consumed_at IS NULL AND status IN (${inList(ACTIVE_REATTEMPT_STATUSES)})) AS rea,
           (SELECT id FROM shipment_actions WHERE tenant_id = ?1 AND shipment_id = ?2 AND id <> ?3 AND action_type <> 'opt_out'
                   AND status IN (${inList(IN_FLIGHT_STATUSES)}) LIMIT 1) AS inflight`,
      )
      .bind(tenantId, shipmentId, ex)
      .first<{ rto: number; opt: number; rea: number; inflight: string | null }>();
    return { verifiedRto: !!row?.rto, verifiedOptOut: !!row?.opt, activeReattempt: !!row?.rea, inFlightActionId: row?.inflight ?? null };
  }

  async nextVersion(tenantId: string, shipmentId: string, actionType: ActionType): Promise<number> {
    const r = await this.db
      .prepare("SELECT COALESCE(MAX(action_version), 0) + 1 AS v FROM shipment_actions WHERE tenant_id = ? AND shipment_id = ? AND action_type = ?")
      .bind(tenantId, shipmentId, actionType)
      .first<{ v: number }>();
    return r?.v ?? 1;
  }

  async assertBinding(tenantId: string, key: string, payloadHash: string): Promise<void> {
    const r = await this.db.prepare("SELECT payload_hash FROM shipment_actions WHERE tenant_id = ? AND idempotency_key = ?").bind(tenantId, key).first<{ payload_hash: string }>();
    if (r && r.payload_hash !== payloadHash) throw new IdempotencyConflictError();
  }

  async create(a: NewAction): Promise<ActionRecord> {
    // Binding first: a conflicting payload is rejected before anything else (and before the TMS).
    await this.assertBinding(a.tenantId, a.idempotencyKey, a.payloadHash);
    const id = newId();
    const payloadCt = await encryptField(this.dataKeyB64, JSON.stringify(a.payload), payloadAad(a.tenantId, id));
    try {
      const row = await this.db
        .prepare(
          `INSERT INTO shipment_actions (id, tenant_id, shipment_id, case_id, awb, action_type, action_version, idempotency_key, payload_hash, payload_ct,
             status, attempts, created_by, created_at, updated_at, lease_until)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)
           RETURNING ${COLS}`,
        )
        .bind(id, a.tenantId, a.shipmentId, a.caseId, a.awb, a.actionType, a.actionVersion, a.idempotencyKey, a.payloadHash, payloadCt, a.createdBy, a.now, a.now, a.leaseUntil)
        .first<Row>();
      if (!row) throw new Error("insert returned no row");
      return await this.toRecord(row);
    } catch (e) {
      throw await this.classifyInsertError(e, a);
    }
  }

  private async classifyInsertError(e: unknown, a: NewAction): Promise<Error> {
    const msg = errText(e);
    if (/RTO_TERMINAL/.test(msg)) return new LedgerConstraintError("RTO_TERMINAL");
    if (/OPTED_OUT/.test(msg)) return new LedgerConstraintError("OPTED_OUT");
    if (!/UNIQUE constraint failed/i.test(msg)) return e instanceof Error ? e : new Error("ledger insert failed");
    // SQLite reports whichever unique index it checks first, so look at the key
    // binding before anything else: a reused key is the same logical action.
    const bound = await this.db
      .prepare("SELECT payload_hash FROM shipment_actions WHERE tenant_id = ? AND idempotency_key = ?")
      .bind(a.tenantId, a.idempotencyKey)
      .first<{ payload_hash: string }>();
    if (bound) return bound.payload_hash === a.payloadHash ? new LedgerConstraintError("DUPLICATE_VERSION") : new IdempotencyConflictError();
    if (/action_version/.test(msg)) return new LedgerConstraintError("DUPLICATE_VERSION");
    // (tenant_id, shipment_id): one of the partial unique indexes. Name it from current state.
    if (a.actionType === "opt_out") return new LedgerConstraintError("OPT_OUT_EXISTS");
    const st = await this.localState(a.tenantId, a.shipmentId);
    if (a.actionType === "reattempt" && st.activeReattempt) return new LedgerConstraintError("ACTIVE_REATTEMPT_EXISTS");
    return new LedgerConstraintError("ACTION_IN_FLIGHT");
  }

  async update(id: string, patch: ActionPatch): Promise<ActionRecord> {
    const sets: string[] = ["updated_at = ?"];
    const args: unknown[] = [patch.now];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      args.push(patch.status);
      if (patch.status === "verified") {
        sets.push("verified_at = COALESCE(verified_at, ?)");
        args.push(patch.now);
      }
    }
    if (patch.attempts !== undefined) {
      sets.push("attempts = ?");
      args.push(patch.attempts);
    }
    if (patch.lastErrorCode !== undefined) {
      sets.push("last_error_code = ?");
      args.push(patch.lastErrorCode);
    }
    if (patch.leaseUntil !== undefined) {
      sets.push("lease_until = ?");
      args.push(patch.leaseUntil);
    }
    if (patch.verification !== undefined) {
      sets.push("verification_json = ?");
      args.push(patch.verification === null ? null : JSON.stringify(patch.verification));
    }
    if (patch.reviewReason !== undefined) {
      sets.push("review_reason = ?");
      args.push(patch.reviewReason);
    }
    if (patch.appendAttempt) {
      sets.push("attempts_json = json_insert(attempts_json, '$[#]', json(?))");
      args.push(JSON.stringify(patch.appendAttempt));
    }
    try {
      const row = await this.db
        .prepare(`UPDATE shipment_actions SET ${sets.join(", ")} WHERE id = ? RETURNING ${COLS}`)
        .bind(...args, id)
        .first<Row>();
      if (!row) throw new Error("unknown action");
      return await this.toRecord(row);
    } catch (e) {
      if (/ACTION_STATUS_FINAL/.test(errText(e))) throw new LedgerConstraintError("ACTION_STATUS_FINAL");
      throw e;
    }
  }

  async get(id: string): Promise<ActionRecord | null> {
    const row = await this.db.prepare(`SELECT ${COLS} FROM shipment_actions WHERE id = ?`).bind(id).first<Row>();
    return row ? this.toRecord(row) : null;
  }

  async findStale(now: number, limit: number): Promise<ActionRecord[]> {
    const { results } = await this.db
      .prepare(
        `SELECT ${COLS} FROM shipment_actions
         WHERE status IN (${inList(IN_FLIGHT_STATUSES)}) AND lease_until IS NOT NULL AND lease_until < ?
         ORDER BY lease_until LIMIT ?`,
      )
      .bind(now, limit)
      .all<Row>();
    return Promise.all(results.map((r) => this.toRecord(r)));
  }

  async claimStale(id: string, now: number, leaseUntil: number): Promise<ActionRecord | null> {
    const row = await this.db
      .prepare(
        `UPDATE shipment_actions SET status = 'unknown', lease_until = ?, updated_at = ?
         WHERE id = ? AND status IN (${inList(IN_FLIGHT_STATUSES)}) AND (lease_until IS NULL OR lease_until < ?)
         RETURNING ${COLS}`,
      )
      .bind(leaseUntil, now, id, now)
      .first<Row>();
    return row ? this.toRecord(row) : null;
  }

  async consumeReattempts(tenantId: string, shipmentId: string, at: number): Promise<number> {
    const r = await this.db
      .prepare(
        `UPDATE shipment_actions SET consumed_at = ?, updated_at = ?
         WHERE tenant_id = ? AND shipment_id = ? AND action_type = 'reattempt' AND status = 'verified' AND consumed_at IS NULL`,
      )
      .bind(at, at, tenantId, shipmentId)
      .run();
    return r.meta.changes ?? 0;
  }
}
