/**
 * GuestLimiter: a sliding-window counter for the public demo, one instance per thing that is limited (one guest,
 * one network, or session creation as a whole).
 *
 * A Durable Object and not the Workers rate-limit binding, which counts per Cloudflare location and is
 * approximate. One instance handles its calls one at a time, so concurrent requests cannot both take the last
 * place; different instances share nothing. It stores times and random tickets only, and deletes them when they expire.
 */
import { DurableObject } from "cloudflare:workers";
import type { AppEnv } from "../env";

export interface LimitRule {
  limit: number;
  windowMs: number;
}
interface State {
  keepMs: number;
  /** Oldest first. */
  places: [at: number, ticket: string][];
}
const KEY = "places";

export class GuestLimiter extends DurableObject<AppEnv> {
  /**
   * Takes one place under ALL rules and returns null, or takes nothing and returns the seconds until every rule
   * has one free. The same ticket never takes a second place, so a caller may repeat a call whose answer was lost.
   */
  async take(ticket: string, rules: LimitRule[], now: number): Promise<number | null> {
    const keepMs = Math.max(...rules.map((r) => r.windowMs));
    const places = ((await this.ctx.storage.get<State>(KEY))?.places ?? []).filter(([at]) => at > now - keepMs);
    if (places.some(([, t]) => t === ticket)) return null;
    let waitMs = 0;
    for (const { limit, windowMs } of rules) {
      const used = places.filter(([at]) => at > now - windowMs);
      if (used.length >= limit) waitMs = Math.max(waitMs, used[used.length - limit]![0] + windowMs - now);
    }
    if (waitMs > 0) return Math.ceil(waitMs / 1000);
    places.push([now, ticket]);
    await this.ctx.storage.put<State>(KEY, { keepMs, places });
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + keepMs);
    return null;
  }

  /** Gives a place back when nothing came of it. Unknown tickets are ignored. */
  async refund(ticket: string): Promise<void> {
    const s = await this.ctx.storage.get<State>(KEY);
    if (s) await this.ctx.storage.put<State>(KEY, { ...s, places: s.places.filter(([, t]) => t !== ticket) });
  }

  override async alarm(): Promise<void> {
    const s = await this.ctx.storage.get<State>(KEY);
    const last = s?.places.at(-1)?.[0];
    if (s && last !== undefined && last + s.keepMs > Date.now()) await this.ctx.storage.setAlarm(last + s.keepMs);
    else await this.ctx.storage.deleteAll();
  }
}
