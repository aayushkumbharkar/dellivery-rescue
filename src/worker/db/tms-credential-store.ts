/**
 * Encrypted TMS bearer-key store (tms_credentials).
 *
 *  - AES-256-GCM with a fresh 96-bit nonce per encryption (domain/privacy/crypto).
 *  - Versioned envelope: ciphertext format "v1.<iv>.<ct>" + key_version column.
 *  - AAD binds a ciphertext to tenant + fingerprint + key version, so a row
 *    cannot be swapped to another tenant or re-labelled to another key version.
 *  - Identity is an HMAC fingerprint (IDENTITY_HMAC_KEY); lookups by key never
 *    decrypt anything.
 *  - The encryption key comes ONLY from a secret (CREDENTIAL_ENCRYPTION_KEY,
 *    optional CREDENTIAL_ENCRYPTION_KEY_PREVIOUS for rotation). There is no
 *    generated fallback: a missing secret is an error, never a new key.
 *  - Decryption happens only server-side. Errors carry names and versions, never
 *    key material or plaintext.
 */
import { b64ToBytes, decryptField, encryptField, tmsKeyFingerprint } from "../../domain/privacy/crypto";
import { keyFitsTenant } from "../config/tenants";

export class MissingSecretError extends Error {
  override readonly name = "MissingSecretError";
  constructor(readonly secret: string) {
    super(`required secret is missing or malformed: ${secret}`);
  }
}

export class KeyVersionUnavailableError extends Error {
  override readonly name = "KeyVersionUnavailableError";
  constructor(readonly keyVersion: number) {
    super(`credential encryption key version ${keyVersion} is not configured`);
  }
}

/** R4: a key belongs to exactly one tenant, never moved or shared silently. The demo tenant takes only the simulator's key. */
export class CredentialTenantConflictError extends Error {
  override readonly name = "CredentialTenantConflictError";
  constructor() {
    super("TMS key belongs to another tenant");
  }
}

export class CredentialDecryptError extends Error {
  override readonly name = "CredentialDecryptError";
  constructor(readonly credentialId: string) {
    super("stored TMS credential could not be decrypted");
  }
}

export interface CredentialKeyring {
  current: { version: number; keyB64: string };
  previous?: { version: number; keyB64: string };
}

export interface CredentialEnv {
  CREDENTIAL_ENCRYPTION_KEY?: string;
  CREDENTIAL_KEY_VERSION?: string;
  CREDENTIAL_ENCRYPTION_KEY_PREVIOUS?: string;
}

function isKey32(v: string | undefined): v is string {
  if (!v) return false;
  try {
    return b64ToBytes(v).length === 32;
  } catch {
    return false;
  }
}

/** Builds the keyring from secrets; throws MissingSecretError (by NAME) if absent. */
export function keyringFromEnv(env: CredentialEnv): CredentialKeyring {
  if (!isKey32(env.CREDENTIAL_ENCRYPTION_KEY)) throw new MissingSecretError("CREDENTIAL_ENCRYPTION_KEY");
  const version = env.CREDENTIAL_KEY_VERSION ? Number(env.CREDENTIAL_KEY_VERSION) : 1;
  if (!Number.isInteger(version) || version < 1) throw new MissingSecretError("CREDENTIAL_KEY_VERSION");
  const ring: CredentialKeyring = { current: { version, keyB64: env.CREDENTIAL_ENCRYPTION_KEY } };
  if (env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS !== undefined && env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS !== "") {
    if (!isKey32(env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS)) throw new MissingSecretError("CREDENTIAL_ENCRYPTION_KEY_PREVIOUS");
    if (version < 2) throw new MissingSecretError("CREDENTIAL_KEY_VERSION");
    ring.previous = { version: version - 1, keyB64: env.CREDENTIAL_ENCRYPTION_KEY_PREVIOUS };
  }
  return ring;
}

const aad = (tenantId: string, fingerprint: string, version: number) => `tms_credential:v1:${tenantId}:${fingerprint}:k${version}`;

interface CredRow {
  id: string;
  tenant_id: string;
  key_fingerprint: string;
  key_ciphertext: string;
  key_version: number;
}

export class TmsCredentialStore {
  constructor(
    private readonly db: D1Database,
    private readonly ring: CredentialKeyring,
    private readonly identityHmacKeyB64: string | undefined,
  ) {
    if (!isKey32(identityHmacKeyB64)) throw new MissingSecretError("IDENTITY_HMAC_KEY");
  }

  fingerprint(apiKey: string): Promise<string> {
    return tmsKeyFingerprint(this.identityHmacKeyB64!, apiKey);
  }

  private keyFor(version: number): string {
    if (version === this.ring.current.version) return this.ring.current.keyB64;
    if (this.ring.previous && version === this.ring.previous.version) return this.ring.previous.keyB64;
    throw new KeyVersionUnavailableError(version);
  }

  /**
   * Stores a key for a tenant, explicitly (idempotent by fingerprint). Returns ids
   * only; the fingerprint is internal and never leaves the server.
   *  - activate: make this the tenant's active key (the configured key after a rotation).
   *  - expiresAt: a TTL (evaluator keys); re-registering extends, never shortens it.
   * A key of ANOTHER tenant (or a real key for the demo tenant) throws CredentialTenantConflictError.
   */
  async put(
    tenantId: string,
    apiKey: string,
    now: number,
    opts: { activate?: boolean; expiresAt?: number | null } = {},
  ): Promise<{ id: string; fingerprint: string; created: boolean }> {
    if (!apiKey) throw new Error("empty TMS API key");
    if (!keyFitsTenant(tenantId, apiKey)) throw new CredentialTenantConflictError();
    const fp = await this.fingerprint(apiKey);
    const existing = await this.db.prepare("SELECT id, tenant_id FROM tms_credentials WHERE key_fingerprint = ?").bind(fp).first<{ id: string; tenant_id: string }>();
    if (existing) {
      if (existing.tenant_id !== tenantId) throw new CredentialTenantConflictError();
      if (opts.expiresAt !== undefined && opts.expiresAt !== null) {
        await this.db.prepare("UPDATE tms_credentials SET expires_at = MAX(COALESCE(expires_at, 0), ?) WHERE id = ? AND expires_at IS NOT NULL").bind(opts.expiresAt, existing.id).run();
      }
      if (opts.activate) await this.activate(tenantId, existing.id, now);
      return { id: existing.id, fingerprint: fp, created: false };
    }
    const id = `cred_${crypto.randomUUID().replaceAll("-", "")}`;
    const v = this.ring.current.version;
    const ct = await encryptField(this.ring.current.keyB64, apiKey, aad(tenantId, fp, v));
    const r = await this.db
      .prepare(
        "INSERT OR IGNORE INTO tms_credentials (id, tenant_id, key_fingerprint, key_ciphertext, key_version, created_at, expires_at, activated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(id, tenantId, fp, ct, v, now, opts.expiresAt ?? null, now)
      .run();
    if ((r.meta.changes ?? 0) === 0) return this.put(tenantId, apiKey, now, opts); // lost a race: re-read
    return { id, fingerprint: fp, created: true };
  }

  /** Marks a credential as the tenant's active key (strictly newest activation). */
  private async activate(tenantId: string, credentialId: string, now: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE tms_credentials SET activated_at = MAX(?, (SELECT COALESCE(MAX(COALESCE(activated_at, created_at)), 0) + 1 FROM tms_credentials WHERE tenant_id = ?2 AND id <> ?3))
         WHERE tenant_id = ?2 AND id = ?3
           AND COALESCE(activated_at, created_at) < (SELECT COALESCE(MAX(COALESCE(activated_at, created_at)), 0) FROM tms_credentials WHERE tenant_id = ?2 AND id <> ?3)`,
      )
      .bind(now, tenantId, credentialId)
      .run();
  }

  /** Decrypts the tenant's active (most recently activated) non-revoked key. Server-side only. */
  async getKey(tenantId: string, now: number = Date.now()): Promise<string | null> {
    const row = await this.db
      .prepare(
        `SELECT id, tenant_id, key_fingerprint, key_ciphertext, key_version FROM tms_credentials
         WHERE tenant_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY COALESCE(activated_at, created_at) DESC, created_at DESC LIMIT 1`,
      )
      .bind(tenantId, now)
      .first<CredRow>();
    return row ? this.usableKey(row) : null;
  }

  /**
   * Decrypts ONE credential of ONE tenant (a conversation's stored reference).
   * Tenant-scoped: another tenant's credential id returns null. Server-side only.
   */
  async getKeyById(tenantId: string, credentialId: string, now: number = Date.now()): Promise<string | null> {
    const row = await this.db
      .prepare(
        `SELECT id, tenant_id, key_fingerprint, key_ciphertext, key_version FROM tms_credentials
         WHERE tenant_id = ? AND id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
      )
      .bind(tenantId, credentialId, now)
      .first<CredRow>();
    return row ? this.usableKey(row) : null;
  }

  /** Checked again on reading: a real key in the demo tenant's rows is never used, however it got there. */
  private async usableKey(row: CredRow): Promise<string | null> {
    const key = await this.decrypt(row);
    return keyFitsTenant(row.tenant_id, key) ? key : null;
  }

  private async decrypt(row: CredRow): Promise<string> {
    const k = this.keyFor(row.key_version);
    try {
      return await decryptField(k, row.key_ciphertext, aad(row.tenant_id, row.key_fingerprint, row.key_version));
    } catch {
      throw new CredentialDecryptError(row.id);
    }
  }

  /** Which tenant owns this key? Fingerprint lookup; nothing is decrypted. */
  async findTenantByKey(apiKey: string): Promise<{ tenantId: string; credentialId: string } | null> {
    const fp = await this.fingerprint(apiKey);
    const row = await this.db.prepare("SELECT id, tenant_id FROM tms_credentials WHERE key_fingerprint = ? AND revoked_at IS NULL").bind(fp).first<{ id: string; tenant_id: string }>();
    return row ? { tenantId: row.tenant_id, credentialId: row.id } : null;
  }

  /**
   * Re-encrypts rows under the previous key version with the current key.
   * Rows that fail to decrypt are skipped and counted (ids only), never fatal.
   */
  async reencryptPrevious(): Promise<{ reencrypted: number; failedIds: string[] }> {
    if (!this.ring.previous) return { reencrypted: 0, failedIds: [] };
    const { results } = await this.db
      .prepare("SELECT id, tenant_id, key_fingerprint, key_ciphertext, key_version FROM tms_credentials WHERE key_version = ?")
      .bind(this.ring.previous.version)
      .all<CredRow>();
    let n = 0;
    const failedIds: string[] = [];
    for (const row of results) {
      let pt: string;
      try {
        pt = await this.decrypt(row);
      } catch {
        failedIds.push(row.id);
        continue;
      }
      const v = this.ring.current.version;
      const ct = await encryptField(this.ring.current.keyB64, pt, aad(row.tenant_id, row.key_fingerprint, v));
      const r = await this.db
        .prepare("UPDATE tms_credentials SET key_ciphertext = ?, key_version = ? WHERE id = ? AND key_version = ?")
        .bind(ct, v, row.id, row.key_version)
        .run();
      n += r.meta.changes ?? 0;
    }
    return { reencrypted: n, failedIds };
  }

  async revoke(credentialId: string, now: number): Promise<void> {
    await this.db.prepare("UPDATE tms_credentials SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?").bind(now, credentialId).run();
  }
}
