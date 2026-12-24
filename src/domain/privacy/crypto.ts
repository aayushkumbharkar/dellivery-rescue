/**
 * WebCrypto helpers (work in Workers and Node >= 20). Keys come from platform
 * secrets as base64-encoded 32-byte values and are never logged.
 *
 * Ciphertext format: "v1.<iv-b64>.<ciphertext-b64>" (AES-256-GCM, 96-bit IV).
 * Associated data binds a ciphertext to its purpose (e.g. "tms_credential:<tenant>")
 * so a value cannot be swapped into another column/row undetected.
 */
const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToB64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function keyBytes(b64: string): Uint8Array<ArrayBuffer> {
  const raw = b64ToBytes(b64);
  if (raw.length !== 32) throw new Error("crypto: key must decode to 32 bytes");
  return raw;
}

async function aesKey(b64: string): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", keyBytes(b64), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptField(keyB64: string, plaintext: string, aad: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: enc.encode(aad) },
    await aesKey(keyB64),
    enc.encode(plaintext),
  );
  return `v1.${bytesToB64(iv)}.${bytesToB64(new Uint8Array(ct))}`;
}

export async function decryptField(keyB64: string, token: string, aad: string): Promise<string> {
  const [v, ivB64, ctB64] = token.split(".");
  if (v !== "v1" || !ivB64 || !ctB64) throw new Error("crypto: unsupported ciphertext format");
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: b64ToBytes(ivB64), additionalData: enc.encode(aad) },
    await aesKey(keyB64),
    b64ToBytes(ctB64),
  );
  return dec.decode(pt);
}

export async function hmacSha256Hex(keyB64: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", keyBytes(keyB64), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Identity of a TMS bearer key (rate-limiter name, tenant lookup). Never the key itself. */
export function tmsKeyFingerprint(hmacKeyB64: string, tmsKey: string): Promise<string> {
  return hmacSha256Hex(hmacKeyB64, `tms_key:v1|${tmsKey}`);
}
