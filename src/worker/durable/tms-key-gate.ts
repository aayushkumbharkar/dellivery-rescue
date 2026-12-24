/**
 * TmsKeyGate — one instance per TMS bearer key, addressed by the key's HMAC
 * fingerprint (idFromName(fingerprint)); the key itself never reaches the DO.
 *
 * Owns ONLY the shared request budget for that key (reserve-and-return, so
 * requests are never held open inside the DO) and the 429 pause. It is not a
 * source of truth for anything business-related; losing its state only makes
 * the next window conservative.
 */
import { DurableObject } from "cloudflare:workers";
import { SlotLimiter, type Priority, type SlotLimiterConfig, type SlotLimiterState } from "../../domain/ratelimit/slot-limiter";
import type { AppEnv } from "../env";

const STATE_KEY = "limiter";

export class TmsKeyGate extends DurableObject<AppEnv> {
  private limiter: SlotLimiter;
  private readonly cfg: SlotLimiterConfig;

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    const limit = Math.max(2, Math.min(30, Number(env.TMS_RATE_LIMIT_PER_MINUTE) || 24));
    this.cfg = { limit, windowMs: 60_000, interactiveReserve: Math.max(1, Math.floor(limit / 4)) };
    this.limiter = new SlotLimiter(this.cfg);
    void ctx.blockConcurrencyWhile(async () => {
      const s = await ctx.storage.get<SlotLimiterState>(STATE_KEY);
      if (s) this.limiter = SlotLimiter.fromState(this.cfg, s);
    });
  }

  /** Returns when the caller may send; the caller waits outside the DO. */
  async reserve(priority: Priority, now: number = Date.now()): Promise<{ at: number; waitMs: number }> {
    const r = this.limiter.reserve(now, priority);
    await this.ctx.storage.put(STATE_KEY, this.limiter.toState());
    return r;
  }

  /** Record a 429 Retry-After so every caller of this key backs off. */
  async pause(retryAfterSeconds: number, now: number = Date.now()): Promise<void> {
    this.limiter.pauseUntil(now + Math.max(1, retryAfterSeconds) * 1000);
    await this.ctx.storage.put(STATE_KEY, this.limiter.toState());
  }
}
