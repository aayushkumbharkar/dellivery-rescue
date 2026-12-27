/**
 * GuestLimiter: one sliding-window counter per instance, for the public demo's guests.
 *
 * A Durable Object and not the Workers rate-limit binding, which counts per Cloudflare location and is
 * approximate, so it cannot hold an overall limit. One instance handles its calls one at a time, so
 * concurrent requests cannot both take the last place. It stores timestamps only, and deletes them after the window.
 */
import { DurableObject } from "cloudflare:workers";
import type { AppEnv } from "../env";

const HITS = "hits";

export class GuestLimiter extends DurableObject<AppEnv> {
  /** Takes a place and returns null, or returns the seconds until one is free. */
  async take(limit: number, windowMs: number, now: number): Promise<number | null> {
    const hits = ((await this.ctx.storage.get<number[]>(HITS)) ?? []).filter((t) => t > now - windowMs);
    if (hits.length >= limit) return Math.max(1, Math.ceil((hits[hits.length - limit]! + windowMs - now) / 1000));
    hits.push(now);
    await this.ctx.storage.put(HITS, hits);
    await this.ctx.storage.setAlarm(Date.now() + windowMs);
    return null;
  }

  async reset(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  override async alarm(): Promise<void> {
    await this.reset();
  }
}
