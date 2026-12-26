/** Session token: HMAC-signed, expiring claims. Pure (no bindings), so it is unit-tested directly. */
import { b64ToBytes, hmacSha256Hex } from "../../domain/privacy/crypto";

export interface SessionClaims {
  userId: string;
  tenantId: string;
  epoch: number;
  expiresAt: number;
}

export const SESSION_TTL_MS = 8 * 60 * 60_000;
export const SESSION_COOKIE = "dr_ops";
export const ACCESS_KEY_RE = /^drk_[A-Za-z0-9_-]{43}$/;

export function isSessionSecret(v: string | undefined): v is string {
  if (!v) return false;
  try {
    return b64ToBytes(v).length === 32;
  } catch {
    return false;
  }
}

export const b64url = (s: string) => btoa(s).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const unb64url = (s: string) => atob(s.replaceAll("-", "+").replaceAll("_", "/"));

const sign = (secret: string, payload: string) => hmacSha256Hex(secret, `ops-session:v1|${payload}`);

function equalHex(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export async function signSession(secret: string, c: SessionClaims): Promise<string> {
  const payload = b64url(JSON.stringify({ u: c.userId, t: c.tenantId, e: c.epoch, x: c.expiresAt }));
  return `${payload}.${await sign(secret, payload)}`;
}

export async function verifySession(secret: string, token: string, now: number): Promise<SessionClaims | null> {
  const [payload, sig, extra] = token.split(".");
  if (!payload || !sig || extra !== undefined) return null;
  if (!equalHex(await sign(secret, payload), sig)) return null;
  try {
    const p = JSON.parse(unb64url(payload)) as { u?: unknown; t?: unknown; e?: unknown; x?: unknown };
    if (typeof p.u !== "string" || typeof p.t !== "string" || typeof p.e !== "number" || typeof p.x !== "number" || p.x <= now) return null;
    return { userId: p.u, tenantId: p.t, epoch: p.e, expiresAt: p.x };
  } catch {
    return null;
  }
}
