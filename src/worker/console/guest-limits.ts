/**
 * Rate limits of the demo console's guests. They bound abuse only: ownership, idempotency and consent are decided
 * in D1, and tenant and role on every request, whatever happens here.
 *
 *  - Changes are counted per guest, in that guest's own object. Nothing is shared between guests.
 *  - New sessions are counted per network and overall. Both places are given back unless a session was created.
 *  - A caller charges a change only when it is about to be written: after validation, permission and ownership.
 */
import { hmacSha256Hex } from "../../domain/privacy/crypto";
import type { LimitRule } from "../durable/guest-limiter";
import type { AppEnv } from "../env";
import { networkOf } from "./guest-rules";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** [ASSUMPTION] Reasons are in docs/stage-6-decisions.md, "Guest limits". */
export const GUEST_LIMITS = {
  sessionsPerNetwork: [{ limit: 100, windowMs: HOUR }],
  sessionsOverall: [{ limit: 1_000, windowMs: HOUR }, { limit: 3_000, windowMs: 24 * HOUR }],
  changesPerGuest: [{ limit: 60, windowMs: MINUTE }, { limit: 600, windowMs: 2 * HOUR }],
} satisfies Record<string, LimitRule[]>;

export type GuestLimitCode = "GUEST_SESSION_LIMIT" | "GUEST_CHANGE_LIMIT" | "GUEST_LIMITER_UNAVAILABLE";
const UNAVAILABLE_RETRY_SECONDS = 5;

/** Nothing was changed. The console routes turn it into a 429, or a 503 when the limiter itself failed. */
export class GuestLimitError extends Error {
  override readonly name = "GuestLimitError";
  constructor(
    readonly code: GuestLimitCode,
    readonly retryAfterSeconds: number,
    /** Why the limiter failed, for the log: the error's name and Cloudflare's own flags, never its message. */
    readonly reason: string | null = null,
  ) {
    super(code);
  }
}

/** A taken place; `refund` gives it back when the change or session did not happen. */
export interface Permit {
  refund(): Promise<void>;
}
/** Called by a write path at the moment it is about to write. Throws GuestLimitError. */
export type Admit = () => Promise<Permit>;

async function take(env: AppEnv, name: string, rules: LimitRule[], code: GuestLimitCode, now: number): Promise<Permit> {
  const ticket = crypto.randomUUID().slice(0, 13);
  const stub = () => env.GUEST_LIMITER!.get(env.GUEST_LIMITER!.idFromName(name));
  let wait: number | null;
  try {
    // One repeat with the same ticket: an object that restarts (a deployment, a dropped connection) fails once.
    wait = await stub().take(ticket, rules, now).catch(() => stub().take(ticket, rules, now));
  } catch (e) {
    const f = e as { name?: unknown; retryable?: unknown; overloaded?: unknown; durableObjectReset?: unknown } | null;
    const reason = [String(f?.name ?? "unknown"), ...(["retryable", "overloaded", "durableObjectReset"] as const).filter((k) => f?.[k] === true)].join(" ");
    throw new GuestLimitError("GUEST_LIMITER_UNAVAILABLE", UNAVAILABLE_RETRY_SECONDS, reason);
  }
  if (wait !== null) throw new GuestLimitError(code, wait);
  // A place that cannot be given back expires by itself.
  return { refund: () => stub().refund(ticket).catch(() => undefined) };
}

/** The address is used only as a keyed hash that names a counter; it is neither stored nor logged. */
export async function admitGuestSession(env: AppEnv, ip: string | undefined, now: number): Promise<Permit> {
  const network = await hmacSha256Hex(env.IDENTITY_HMAC_KEY!, `guest-network:v1|${networkOf(ip ?? "unknown")}`);
  const mine = await take(env, `sessions:${network}`, GUEST_LIMITS.sessionsPerNetwork, "GUEST_SESSION_LIMIT", now);
  try {
    const all = await take(env, "sessions:all", GUEST_LIMITS.sessionsOverall, "GUEST_SESSION_LIMIT", now);
    return { refund: async () => void (await Promise.all([mine.refund(), all.refund()])) };
  } catch (e) {
    await mine.refund();
    throw e;
  }
}

export const admitGuestChange = (env: AppEnv, guestId: string, now: number): Promise<Permit> =>
  take(env, `changes:${guestId}`, GUEST_LIMITS.changesPerGuest, "GUEST_CHANGE_LIMIT", now);
