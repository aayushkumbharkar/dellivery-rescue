/** Encrypted TMS credential store on local D1. Fake keys only. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  CredentialDecryptError,
  KeyVersionUnavailableError,
  MissingSecretError,
  TmsCredentialStore,
  keyringFromEnv,
} from "../../src/worker/db/tms-credential-store";

const NOW = 1_766_480_000_000;
const FAKE_KEY = "sk_test_FAKE_credential_store_key_123";
const OTHER_32 = btoa("another-fake-32-byte-key-0000000"); // 32 bytes
const uid = (p: string) => `${p}_${crypto.randomUUID().replaceAll("-", "")}`;

async function tenant(): Promise<string> {
  const id = uid("t");
  await env.DB.prepare("INSERT INTO tenants (id, kind, name, created_at) VALUES (?, 'production', 'T', ?)").bind(id, NOW).run();
  return id;
}
const store = (ring = keyringFromEnv(env)) => new TmsCredentialStore(env.DB, ring, env.IDENTITY_HMAC_KEY);

describe("TmsCredentialStore", () => {
  it("encrypts on put, decrypts on get; the stored row never holds the key", async () => {
    const t = await tenant();
    const s = store();
    const put = await s.put(t, FAKE_KEY, NOW);
    expect(put.created).toBe(true);
    expect(put.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    const raw = await env.DB.prepare("SELECT * FROM tms_credentials WHERE id = ?").bind(put.id).first<Record<string, unknown>>();
    expect(JSON.stringify(raw)).not.toContain(FAKE_KEY);
    expect(raw!.key_version).toBe(1);
    expect(await s.getKey(t)).toBe(FAKE_KEY);
    expect(await s.findTenantByKey(FAKE_KEY)).toEqual({ tenantId: t, credentialId: put.id });
  });

  it("put is idempotent by fingerprint and refuses to move a key to another tenant", async () => {
    const t = await tenant();
    const s = store();
    const key = `${FAKE_KEY}-${crypto.randomUUID()}`;
    const a = await s.put(t, key, NOW);
    const b = await s.put(t, key, NOW + 1);
    expect(b).toEqual({ ...a, created: false });
    await expect(s.put(await tenant(), key, NOW)).rejects.toThrow(/another tenant/);
  });

  it("two encryptions of the same key use different nonces", async () => {
    const t1 = await tenant();
    const t2 = await tenant();
    const s = store();
    const a = await s.put(t1, `${FAKE_KEY}-a`, NOW);
    const b = await s.put(t2, `${FAKE_KEY}-b`, NOW);
    const rows = await env.DB.prepare("SELECT key_ciphertext FROM tms_credentials WHERE id IN (?, ?)").bind(a.id, b.id).all<{ key_ciphertext: string }>();
    const ivs = rows.results.map((r) => r.key_ciphertext.split(".")[1]);
    expect(new Set(ivs).size).toBe(2);
  });

  it("wrong key -> CredentialDecryptError (no plaintext, no key in the message)", async () => {
    const t = await tenant();
    await store().put(t, `${FAKE_KEY}-w`, NOW);
    const wrong = store({ current: { version: 1, keyB64: OTHER_32 } });
    const err = await wrong.getKey(t).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CredentialDecryptError);
    expect(String((err as Error).message)).not.toContain(FAKE_KEY);
    expect(String((err as Error).message)).not.toContain(OTHER_32);
  });

  it("a ciphertext moved to another tenant's row does not decrypt (AAD binding)", async () => {
    const t1 = await tenant();
    const t2 = await tenant();
    const s = store();
    await s.put(t1, `${FAKE_KEY}-m1`, NOW);
    const b = await s.put(t2, `${FAKE_KEY}-m2`, NOW);
    await env.DB.prepare("UPDATE tms_credentials SET key_ciphertext = (SELECT key_ciphertext FROM tms_credentials WHERE tenant_id = ?) WHERE id = ?").bind(t1, b.id).run();
    await expect(s.getKey(t2)).rejects.toBeInstanceOf(CredentialDecryptError);
  });

  it("key-version mismatch -> KeyVersionUnavailableError; rotation re-encrypts with the current key", async () => {
    const t = await tenant();
    const v1 = keyringFromEnv(env);
    await store(v1).put(t, `${FAKE_KEY}-r`, NOW);
    // Rotated config WITHOUT the previous key: version 1 rows are unreadable, by name.
    const v2only = keyringFromEnv({ CREDENTIAL_ENCRYPTION_KEY: OTHER_32, CREDENTIAL_KEY_VERSION: "2" });
    await expect(store(v2only).getKey(t)).rejects.toBeInstanceOf(KeyVersionUnavailableError);
    // Rotated config WITH the previous key: readable, then re-encrypted to v2.
    const v2 = keyringFromEnv({ CREDENTIAL_ENCRYPTION_KEY: OTHER_32, CREDENTIAL_KEY_VERSION: "2", CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: env.CREDENTIAL_ENCRYPTION_KEY });
    expect(await store(v2).getKey(t)).toBe(`${FAKE_KEY}-r`);
    const rot = await store(v2).reencryptPrevious();
    expect(rot.reencrypted).toBeGreaterThanOrEqual(1);
    for (const id of rot.failedIds) expect(id).toMatch(/^cred_/); // tampered rows from other tests: ids only
    expect(await store(v2only).getKey(t)).toBe(`${FAKE_KEY}-r`);
  });

  it("missing or malformed secrets fail by NAME; no key is generated", () => {
    expect(() => keyringFromEnv({})).toThrow(MissingSecretError);
    expect(() => keyringFromEnv({ CREDENTIAL_ENCRYPTION_KEY: "short" })).toThrow(/CREDENTIAL_ENCRYPTION_KEY/);
    expect(() => keyringFromEnv({ CREDENTIAL_ENCRYPTION_KEY: OTHER_32, CREDENTIAL_ENCRYPTION_KEY_PREVIOUS: OTHER_32 })).toThrow(/CREDENTIAL_KEY_VERSION/);
    expect(() => new TmsCredentialStore(env.DB, keyringFromEnv(env), undefined)).toThrow(/IDENTITY_HMAC_KEY/);
  });

  it("revoked keys are not returned", async () => {
    const t = await tenant();
    const s = store();
    const a = await s.put(t, `${FAKE_KEY}-rv`, NOW);
    await s.revoke(a.id, NOW + 1);
    expect(await s.getKey(t)).toBeNull();
    expect(await s.findTenantByKey(`${FAKE_KEY}-rv`)).toBeNull();
  });
});
