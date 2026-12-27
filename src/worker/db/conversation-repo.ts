/**
 * D1 conversation + message repository (Stage 3). D1 is the source of truth:
 * a conversation survives Worker and Durable Object restarts, and every turn is
 * a separate HTTP request that reloads it from here.
 *
 * Privacy:
 *  - engine state (draft address etc.), the protected customer record and every
 *    message body are AES-256-GCM "v1." ciphertext with AAD bound to tenant +
 *    conversation (+ message id), so a ciphertext cannot be replayed into another
 *    row or tenant;
 *  - plaintext columns hold only safe metadata (state, language, stage, field
 *    NAMES, timestamps); masked_body is left NULL in Stage 3 (free text can carry
 *    new PII that no scrubber can recognise; the ciphertext is the only copy);
 *  - decryption happens only here, server-side, when the application needs it.
 *
 * Tenant scope: every lookup takes a tenant id; a conversation id from another
 * tenant is simply not found.
 */
import type { EngineState } from "../../domain/conversation/engine";
import { decryptField, encryptField } from "../../domain/privacy/crypto";
import type { ConversationStateName, Language, ProtectedCustomer, Script } from "../../shared/contracts/domain";
import { GUARD_SQL, guardBinds, type CommitGuard, type SqlCondition } from "./commit-guard";

export interface ConversationRow {
  id: string;
  tenant_id: string;
  case_id: string;
  shipment_id: string;
  channel: "chat" | "voice_sim" | "eval";
  state: ConversationStateName;
  language: Language;
  script: Script | null;
  state_ct: string | null;
  customer_ct: string | null;
  brand_id: string | null;
  credential_id: string | null;
  contact_hmac: string | null;
  reason_code: string | null;
  eligibility_code: string | null;
  workflow_stage: string | null;
  awaiting_field: "line1" | "landmark" | "pincode" | null;
  collected_fields_json: string;
  confirmation_status: "none" | "awaiting" | "confirmed" | "declined";
  reminder_status: "none" | "scheduled" | "sent" | "escalated" | "suppressed" | "cancelled";
  takeover_operator_id: string | null;
  takeover_epoch: number;
  takeover_at: number | null;
  reminder_count: number;
  last_inbound_at: number | null;
  last_outbound_at: number | null;
  version: number;
  created_at: number;
  updated_at: number;
}

/** A held D1 turn lease. `fence` must be presented at commit (commit-guard.ts). */
export interface ConversationLease {
  tenantId: string;
  conversationId: string;
  owner: string;
  fence: number;
  expiresAt: number;
  /** For a customer's turn: when it began, on the business clock. */
  wroteAt: number | null;
}

export interface StoredMessage {
  id: string;
  seq: number;
  direction: "inbound" | "outbound";
  sender: "customer" | "agent" | "operator" | "system";
  text: string;
  language: Language | null;
  createdAt: number;
}

/** Conversation-level metadata derived from engine state (no PII). */
export interface TurnMetadata {
  state: ConversationStateName;
  language: Language;
  script: Script;
  workflowStage: string;
  awaitingField: "line1" | "landmark" | "pincode" | null;
  collectedFields: Record<string, string | boolean | null>;
  confirmationStatus: ConversationRow["confirmation_status"];
}

const COLS = `id, tenant_id, case_id, shipment_id, channel, state, language, script, state_ct, customer_ct, brand_id, credential_id, contact_hmac,
  reason_code, eligibility_code, workflow_stage, awaiting_field, collected_fields_json, confirmation_status, reminder_status, takeover_operator_id,
  takeover_epoch, takeover_at, reminder_count, last_inbound_at, last_outbound_at, version, created_at, updated_at`;

const stateAad = (t: string, id: string) => `conversation.state:v1:${t}:${id}`;
const customerAad = (t: string, id: string) => `conversation.customer:v1:${t}:${id}`;
const messageAad = (t: string, conv: string, msgId: string) => `message.body:v1:${t}:${conv}:${msgId}`;

/** >= 128 bits of randomness, URL-safe, 25 chars (the column requires >= 22). */
export function newConversationId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return `cv_${btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")}`;
}

export const CONVERSATION_ID_RE = /^cv_[A-Za-z0-9_-]{22}$/;

const MESSAGE_COLS = "id, conversation_id, seq, direction, sender, body_ct, language, created_at";
export interface MessageRow {
  id: string;
  conversation_id: string;
  seq: number;
  direction: StoredMessage["direction"];
  sender: StoredMessage["sender"];
  body_ct: string;
  language: Language | null;
  created_at: number;
}

export class ConversationRepository {
  constructor(
    private readonly db: D1Database,
    private readonly dataKeyB64: string,
  ) {
    if (!dataKeyB64) throw new Error("DATA_ENCRYPTION_KEY is not configured");
  }

  async get(tenantId: string, id: string): Promise<ConversationRow | null> {
    return this.db.prepare(`SELECT ${COLS} FROM conversations WHERE tenant_id = ? AND id = ?`).bind(tenantId, id).first<ConversationRow>();
  }

  async latestForCase(tenantId: string, caseId: string): Promise<ConversationRow | null> {
    return this.db
      .prepare(`SELECT ${COLS} FROM conversations WHERE tenant_id = ? AND case_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`)
      .bind(tenantId, caseId)
      .first<ConversationRow>();
  }

  encryptState(tenantId: string, id: string, s: EngineState): Promise<string> {
    return encryptField(this.dataKeyB64, JSON.stringify(s), stateAad(tenantId, id));
  }
  async decryptState(row: ConversationRow): Promise<EngineState | null> {
    return row.state_ct ? (JSON.parse(await decryptField(this.dataKeyB64, row.state_ct, stateAad(row.tenant_id, row.id))) as EngineState) : null;
  }
  encryptCustomer(tenantId: string, id: string, c: ProtectedCustomer): Promise<string> {
    return encryptField(this.dataKeyB64, JSON.stringify(c), customerAad(tenantId, id));
  }
  async decryptCustomer(row: ConversationRow): Promise<ProtectedCustomer | null> {
    return row.customer_ct ? (JSON.parse(await decryptField(this.dataKeyB64, row.customer_ct, customerAad(row.tenant_id, row.id))) as ProtectedCustomer) : null;
  }

  insertStmt(r: Omit<ConversationRow, "version" | "takeover_epoch" | "takeover_operator_id" | "takeover_at" | "reminder_count" | "reminder_status"> & { reminder_status?: ConversationRow["reminder_status"] }): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO conversations (id, tenant_id, case_id, shipment_id, channel, state, language, script, state_ct, customer_ct, brand_id, credential_id,
           contact_hmac, reason_code, eligibility_code, workflow_stage, awaiting_field, collected_fields_json, confirmation_status, reminder_status,
           last_inbound_at, last_outbound_at, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .bind(
        r.id, r.tenant_id, r.case_id, r.shipment_id, r.channel, r.state, r.language, r.script, r.state_ct, r.customer_ct, r.brand_id, r.credential_id,
        r.contact_hmac, r.reason_code, r.eligibility_code, r.workflow_stage, r.awaiting_field, r.collected_fields_json, r.confirmation_status,
        r.reminder_status ?? "none", r.last_inbound_at, r.last_outbound_at, r.created_at, r.updated_at,
      );
  }

  // ------------------------------------------------------------ D1 turn lease (fenced)

  /**
   * Takes the conversation's turn lease if it is free or expired (wall clock). Each
   * acquisition increments lease_fence, so an older owner's fence can never match again.
   * `wroteAt`: a customer's message is what takes it.
   */
  async acquireLease(tenantId: string, id: string, owner: string, wallNow: number, ttlMs: number, wroteAt: number | null = null): Promise<ConversationLease | null> {
    const r = await this.db
      .prepare(
        `UPDATE conversations SET lease_owner = ?, lease_expires_at = ?, lease_fence = lease_fence + 1, customer_wrote_at = MAX(COALESCE(?, customer_wrote_at, 0), COALESCE(customer_wrote_at, 0))
         WHERE tenant_id = ? AND id = ? AND (lease_owner IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ?)
         RETURNING lease_fence, lease_expires_at`,
      )
      .bind(owner, wallNow + ttlMs, wroteAt, tenantId, id, wallNow)
      .first<{ lease_fence: number; lease_expires_at: number }>();
    return r ? { tenantId, conversationId: id, owner, fence: r.lease_fence, expiresAt: r.lease_expires_at, wroteAt } : null;
  }

  /** The customer wrote, whether or not the message can be handled. Needs no lease: it moves no state or version. */
  async customerWrote(tenantId: string, id: string, at: number): Promise<void> {
    await this.db.prepare("UPDATE conversations SET customer_wrote_at = MAX(?, COALESCE(customer_wrote_at, 0)) WHERE tenant_id = ? AND id = ?").bind(at, tenantId, id).run();
  }

  /** Releases only the lease this owner still holds (a newer owner's lease is untouched). */
  async releaseLease(l: ConversationLease): Promise<void> {
    await this.db
      .prepare("UPDATE conversations SET lease_owner = NULL, lease_expires_at = NULL WHERE tenant_id = ? AND id = ? AND lease_owner = ? AND lease_fence = ?")
      .bind(l.tenantId, l.conversationId, l.owner, l.fence)
      .run();
  }

  /**
   * The fenced head of a commit batch: applies `set` and bumps version only if the row is
   * still at `row.version` AND this owner still holds an unexpired lease with its fence.
   * Returns the guard every other statement of the batch must carry (commit-guard.ts).
   */
  fencedHeadStmt(
    row: ConversationRow,
    l: ConversationLease,
    wallNow: number,
    set: string,
    binds: unknown[],
    extra: { where: string; binds: unknown[] } = { where: "", binds: [] },
  ): { stmt: D1PreparedStatement; guard: CommitGuard } {
    const stmt = this.db
      .prepare(
        `UPDATE conversations SET ${set}, version = version + 1
         WHERE tenant_id = ? AND id = ? AND version = ? AND lease_owner = ? AND lease_fence = ? AND lease_expires_at > ?${extra.where ? ` AND ${extra.where}` : ""}`,
      )
      .bind(...binds, row.tenant_id, row.id, row.version, l.owner, l.fence, wallNow, ...extra.binds);
    return { stmt, guard: { tenantId: row.tenant_id, conversationId: row.id, version: row.version + 1, owner: l.owner, fence: l.fence } };
  }

  /**
   * Fenced turn commit head: engine state + the inbound bookkeeping (last_inbound_at,
   * reminder cancelled) in ONE conditional update.
   */
  turnCommitHead(row: ConversationRow, l: ConversationLease, wallNow: number, stateCt: string | null, m: TurnMetadata, now: number, outbound: boolean, extra?: { where: string; binds: unknown[] }) {
    return this.fencedHeadStmt(
      row,
      l,
      wallNow,
      `state = ?, language = ?, script = ?, state_ct = ?, workflow_stage = ?, awaiting_field = ?, collected_fields_json = ?, confirmation_status = ?,
       last_outbound_at = CASE WHEN ? THEN ? ELSE last_outbound_at END, last_inbound_at = ?,
       reminder_status = CASE WHEN reminder_status = 'scheduled' THEN 'cancelled' ELSE reminder_status END, updated_at = ?`,
      [m.state, m.language, m.script, stateCt, m.workflowStage, m.awaitingField, JSON.stringify(m.collectedFields), m.confirmationStatus, outbound ? 1 : 0, now, now, now],
      extra,
    );
  }

  /** Fenced head for a turn that records the inbound message only (no agent reply). */
  inboundOnlyHead(row: ConversationRow, l: ConversationLease, wallNow: number, now: number) {
    return this.fencedHeadStmt(
      row,
      l,
      wallNow,
      "last_inbound_at = ?, reminder_status = CASE WHEN reminder_status = 'scheduled' THEN 'cancelled' ELSE reminder_status END, updated_at = ?",
      [now, now],
    );
  }

  /**
   * One encrypted message. seq = max + 1 inside the INSERT (turns are serialized by the
   * fenced D1 lease; messages_seq is the unique backstop). With `guard`, the row is written
   * only if the batch's fenced head update took effect; with `only`, only if that holds too.
   */
  async messageStmt(
    tenantId: string,
    conversationId: string,
    m: { direction: StoredMessage["direction"]; sender: StoredMessage["sender"]; text: string; masked: string | null; language: Language | null; at: number },
    guard?: CommitGuard,
    only?: SqlCondition,
  ): Promise<{ id: string; stmt: D1PreparedStatement }> {
    const id = `msg_${crypto.randomUUID().replaceAll("-", "")}`;
    const ct = await encryptField(this.dataKeyB64, m.text, messageAad(tenantId, conversationId, id));
    const cols = "INSERT INTO messages (id, tenant_id, conversation_id, direction, sender, body_ct, masked_body, language, created_at, seq)";
    const values = "?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM messages WHERE tenant_id = ? AND conversation_id = ?)";
    const binds = [id, tenantId, conversationId, m.direction, m.sender, ct, m.masked, m.language, m.at, tenantId, conversationId];
    const on = [...(guard ? [{ sql: GUARD_SQL, binds: guardBinds(guard) as unknown[] }] : []), ...(only ? [only] : [])];
    const stmt = on.length
      ? this.db.prepare(`${cols} SELECT ${values} WHERE ${on.map((c) => c.sql).join(" AND ")}`).bind(...binds, ...on.flatMap((c) => c.binds))
      : this.db.prepare(`${cols} VALUES (${values})`).bind(...binds);
    return { id, stmt };
  }

  /** Decrypted messages in order. Server-side only (tests, future chat UI / Ops console). */
  async listMessages(tenantId: string, conversationId: string): Promise<StoredMessage[]> {
    const { results } = await this.db.prepare(`SELECT ${MESSAGE_COLS} FROM messages WHERE tenant_id = ? AND conversation_id = ? ORDER BY seq, created_at, rowid`).bind(tenantId, conversationId).all<MessageRow>();
    return this.readMessages(tenantId, conversationId, results);
  }

  /** The case's newest conversations and all their messages, as statements for a batch. */
  recentStmts(tenantId: string, caseId: string, limit: number): [conversations: D1PreparedStatement, messages: D1PreparedStatement] {
    const newest = (cols: string) => `SELECT ${cols} FROM conversations WHERE tenant_id = ? AND case_id = ? ORDER BY rowid DESC LIMIT ?`;
    return [
      this.db.prepare(newest(COLS)).bind(tenantId, caseId, limit),
      this.db.prepare(`SELECT ${MESSAGE_COLS} FROM messages WHERE tenant_id = ? AND conversation_id IN (${newest("id")}) ORDER BY seq, created_at, rowid`).bind(tenantId, tenantId, caseId, limit),
    ];
  }

  async readMessages(tenantId: string, conversationId: string, rows: MessageRow[]): Promise<StoredMessage[]> {
    const out: StoredMessage[] = [];
    for (const r of rows) {
      out.push({
        id: r.id,
        seq: r.seq,
        direction: r.direction,
        sender: r.sender,
        text: await decryptField(this.dataKeyB64, r.body_ct, messageAad(tenantId, conversationId, r.id)),
        language: r.language,
        createdAt: r.created_at,
      });
    }
    return out;
  }
}
