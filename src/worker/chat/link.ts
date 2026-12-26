/**
 * Signed, expiring customer chat links (Stage 5).
 *
 *   token = b64url([1, tenantId, conversationId, expiresAtMs]) "." b64url(HMAC-SHA256)
 *
 * The HMAC key is CHAT_LINK_SECRET; the MAC input is domain-separated. The token
 * is a bearer capability for ONE conversation of ONE tenant. It is never logged.
 * The link puts it in the URL fragment, which browsers do not send to servers.
 */
export const DEFAULT_CHAT_LINK_TTL_MS = 72 * 60 * 60_000;

export interface ChatLinkRef {
  tenantId: string;
  conversationId: string;
}

export type ChatLinkResult = ({ ok: true; expiresAt: number } & ChatLinkRef) | { ok: false; code: "LINK_INVALID" | "LINK_EXPIRED" };

const MAX_TOKEN_CHARS = 512;
const CONTEXT = "chat-link:v1.";
const INVALID: ChatLinkResult = { ok: false, code: "LINK_INVALID" };

const encode = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

function decodeText(s: string): string {
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/"));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

async function sign(secretB64: string, payload: string): Promise<string> {
  const raw: Uint8Array<ArrayBuffer> = Uint8Array.from(atob(secretB64), (c) => c.charCodeAt(0));
  if (raw.length !== 32) throw new Error("CHAT_LINK_SECRET is not configured");
  const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return encode(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(CONTEXT + payload))));
}

/** Compares without an early exit, so timing does not reveal the matching prefix. */
function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % b.length);
  return diff === 0;
}

export async function createChatLink(secretB64: string, ref: ChatLinkRef, expiresAt: number): Promise<string> {
  const payload = encode(new TextEncoder().encode(JSON.stringify([1, ref.tenantId, ref.conversationId, expiresAt])));
  return `${payload}.${await sign(secretB64, payload)}`;
}

export const chatLinkPath = (token: string): string => `/c#${token}`;

export async function verifyChatLink(secretB64: string, token: string, now: number): Promise<ChatLinkResult> {
  const parts = token.length <= MAX_TOKEN_CHARS ? token.split(".") : [];
  const [payload, signature] = parts;
  const expected = await sign(secretB64, payload ?? "");
  if (parts.length !== 2 || !payload || !signature || !constantTimeEqual(expected, signature)) return INVALID;
  // Only an authentic payload is parsed.
  const [v, tenantId, conversationId, expiresAt] = JSON.parse(decodeText(payload)) as unknown[];
  if (v !== 1 || typeof tenantId !== "string" || typeof conversationId !== "string" || typeof expiresAt !== "number") return INVALID;
  if (now >= expiresAt) return { ok: false, code: "LINK_EXPIRED" };
  return { ok: true, tenantId, conversationId, expiresAt };
}
