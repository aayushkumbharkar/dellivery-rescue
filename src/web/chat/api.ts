/** Chat API client. The link token travels only in the Authorization header. */
import type { ChatAddressRequest, ChatView } from "../../shared/contracts/chat";

export type ChatResult = { ok: true; view: ChatView } | { ok: false; code: string };

async function call(token: string, path: string, body?: unknown): Promise<ChatResult> {
  try {
    const res = await fetch(`/api/chat${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (res.ok) return { ok: true, view: (await res.json()) as ChatView };
    const error = (await res.json().catch(() => null)) as { error?: { code?: string } } | null;
    return { ok: false, code: error?.error?.code ?? "UNKNOWN" };
  } catch {
    return { ok: false, code: "NETWORK" };
  }
}

export const getConversation = (token: string) => call(token, "/conversation");
export const sendMessage = (token: string, text: string, readback: number | null) => call(token, "/messages", readback === null ? { text } : { text, readback });
export const sendAddress = (token: string, address: ChatAddressRequest) => call(token, "/address", address);
export const sendStop = (token: string) => call(token, "/stop", {});
