/**
 * TmsKeyGate — one instance per TMS bearer key, addressed by the key's HMAC
 * fingerprint (idFromName(fingerprint)); the key itself never reaches the DO,
 * its ID or its storage.
 *
 * Owns ONLY the shared request budget for that key (reserve-and-return, so
 * requests are never held open inside the DO), the 429 pause and PII-free
 * counters. Every TMS HTTP attempt from every isolate goes through here:
 * list pages, lookups, reads, pincode checks, writes, verification reads,
 * retries and failed requests share one budget (Stage 2: 20/min/key).
 *
 * A DO processes one request at a time per instance (input gates), and storage
 * writes are awaited before the reply, so concurrent reserve() calls cannot
 * double-book a slot. Losing its state only makes the next window conservative
 * via the 429 path; it is not a source of business truth.
 */
import { DurableObject } from "cloudflare:workers";
import { SlotLimiter, type Priority, type SlotLimiterConfig, type SlotLimiterState } from "../../domain/ratelimit/slot-limiter";
import { stage2LimiterConfig } from "../../tms/rate-gate";
import type { AppEnv } from "../env";

const STATE_KEY = "limiter";
const STATS_KEY = "stats";

export interface KeyGateStats {
  granted: { interactive: number; background: number };
  deferred: { interactive: number; background: number };
  totalWaitMs: number;
  maxWaitMs: number;
  pauses: number;
  lastPauseSeconds: number | null;
  pausedUntil: number;
  limit: number;
  since: number;
}

function emptyStats(limit: number, now: number): KeyGateStats {
  return {
    granted: { interactive: 0, background: 0 },
    deferred: { interactive: 0, background: 0 },
    totalWaitMs: 0,
    maxWaitMs: 0,
    pauses: 0,
    lastPauseSeconds: null,
    pausedUntil: 0,
    limit,
    since: now,
  };
}

export class TmsKeyGate extends DurableObject<AppEnv> {
  private limiter: SlotLimiter;
  private readonly cfg: SlotLimiterConfig;
  private stats: KeyGateStats;

  constructor(ctx: DurableObjectState, env: AppEnv) {
    super(ctx, env);
    this.cfg = stage2LimiterConfig(Number(env.TMS_RATE_LIMIT_PER_MINUTE) || 20);
    this.limiter = new SlotLimiter(this.cfg);
    this.stats = emptyStats(this.cfg.limit, Date.now());
    void ctx.blockConcurrencyWhile(async () => {
      const s = await ctx.storage.get<SlotLimiterState>(STATE_KEY);
      if (s) this.limiter = SlotLimiter.fromState(this.cfg, s);
      const st = await ctx.storage.get<KeyGateStats>(STATS_KEY);
      if (st) this.stats = { ...st, limit: this.cfg.limit };
    });
  }

  /**
   * Books a slot and returns when the caller may send (the caller waits outside
   * the DO). With maxWaitMs, a slot further away is not booked (granted=false).
   */
  async reserve(priority: Priority, now: number = Date.now(), maxWaitMs?: number): Promise<{ at: number; waitMs: number; granted: boolean }> {
    const r = this.limiter.reserve(now, priority, maxWaitMs ?? Number.POSITIVE_INFINITY);
    if (r.granted) {
      this.stats.granted[priority]++;
      this.stats.totalWaitMs += r.waitMs;
      this.stats.maxWaitMs = Math.max(this.stats.maxWaitMs, r.waitMs);
    } else {
      this.stats.deferred[priority]++;
    }
    await this.ctx.storage.put({ [STATE_KEY]: this.limiter.toState(), [STATS_KEY]: this.stats });
    return r;
  }

  /** Record a 429 Retry-After so every caller of this key backs off. */
  async pause(retryAfterSeconds: number, now: number = Date.now()): Promise<void> {
    this.limiter.pauseUntil(now + Math.max(1, retryAfterSeconds) * 1000);
    this.stats.pauses++;
    this.stats.lastPauseSeconds = retryAfterSeconds;
    this.stats.pausedUntil = this.limiter.pausedUntilMs;
    await this.ctx.storage.put({ [STATE_KEY]: this.limiter.toState(), [STATS_KEY]: this.stats });
  }

  /** Counters only: no key material, AWBs or request details. */
  async getStats(): Promise<KeyGateStats> {
    return { ...this.stats, pausedUntil: this.limiter.pausedUntilMs };
  }
}
