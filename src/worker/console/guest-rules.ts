/**
 * Who a demo guest is, and when they are gone. Pure, so authentication, the takeover rules and the cron agree.
 * A guest is a `users` row whose id starts with "gst_": every other operator id is generated as "usr_…".
 */
import { DEMO_TENANT_ID } from "../config/tenants";

export const GUEST_TTL_MS = 2 * 60 * 60_000;
const GUEST_PREFIX = "gst_";

/** The first id a guest created at this moment could have: ids sort by creation time. */
export const guestIdAt = (at: number): string => `${GUEST_PREFIX}${at.toString(16).padStart(12, "0")}`;
export const newGuestId = (now: number): string => `${guestIdAt(now)}${crypto.randomUUID().replaceAll("-", "").slice(-20)}`;
export const isGuestId = (id: string): boolean => id.startsWith(GUEST_PREFIX);
export const demoEnabled = (env: { DEMO_ENABLED?: string }): boolean => env.DEMO_ENABLED === "true";

/** Guests created at or before this moment are gone; with the demo switched off, all of them. */
export const guestCutoff = (env: { DEMO_ENABLED?: string }, now: number): number => (demoEnabled(env) ? now - GUEST_TTL_MS : Number.MAX_SAFE_INTEGER);

/** Checked on every request, against the stored user: tenant, role and age, whatever the session token says. */
export const guestMayAct = (env: { DEMO_ENABLED?: string }, u: { tenantId: string; role: string; createdAt: number }, now: number): boolean =>
  u.tenantId === DEMO_TENANT_ID && u.role === "ops_agent" && u.createdAt > guestCutoff(env, now);

/** The part of an address one visitor controls: the whole IPv4 address, or an IPv6 /64. */
export function networkOf(ip: string): string {
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.toLowerCase().split("::");
  const a = head ? head.split(":") : [];
  const b = tail ? tail.split(":") : [];
  const groups = tail === undefined ? a : [...a, ...Array<string>(Math.max(0, 8 - a.length - b.length)).fill("0"), ...b];
  return groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":");
}
