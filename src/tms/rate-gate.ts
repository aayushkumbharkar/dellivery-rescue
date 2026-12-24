/**
 * RateGate: every TMS HTTP attempt (first try, retry, failure, verification read)
 * acquires one slot first. Production uses DurableRateGate (TmsKeyGate DO,
 * shared across isolates). InMemoryRateGate is for unit tests and the Node-side
 * live sandbox suite (one process) — never the sole control in the Worker.
 */
import { SlotLimiter, type Priority, type SlotLimiterConfig } from "../domain/ratelimit/slot-limiter";

export type { Priority };

/** The next slot is further away than the caller may wait; nothing was booked or sent. */
export class RateGateDeferred extends Error {
  override readonly name = "RateGateDeferred";
  constructor(readonly retryAfterMs: number) {
    super("rate budget deferred");
  }
}

export interface RateGate {
  /** Resolves when the caller may send; throws RateGateDeferred if that is beyond the caller's wait limit. */
  acquire(priority: Priority): Promise<{ waitMs: number }>;
  /** A 429 told us to back off: pause every caller of this key. */
  pause(retryAfterSeconds: number): Promise<void>;
}

/** Stage 2 operating policy: 20/min/key (live hard limit 30). */
export function stage2LimiterConfig(limitPerMinute: number): SlotLimiterConfig {
  const limit = Math.max(4, Math.min(30, Math.floor(limitPerMinute) || 20));
  return { limit, windowMs: 60_000, interactiveReserve: Math.max(1, Math.floor(limit / 4)), backgroundFloor: Math.max(1, Math.floor(limit / 10)) };
}

export class InMemoryRateGate implements RateGate {
  private readonly limiter: SlotLimiter;
  constructor(
    cfg: SlotLimiterConfig,
    private readonly now: () => number = () => Date.now(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private readonly maxWaitMs = Number.POSITIVE_INFINITY,
  ) {
    this.limiter = new SlotLimiter(cfg);
  }
  async acquire(priority: Priority): Promise<{ waitMs: number }> {
    const r = this.limiter.reserve(this.now(), priority, this.maxWaitMs);
    if (!r.granted) throw new RateGateDeferred(r.waitMs);
    if (r.waitMs > 0) await this.sleep(r.waitMs);
    return { waitMs: r.waitMs };
  }
  async pause(retryAfterSeconds: number): Promise<void> {
    this.limiter.pauseUntil(this.now() + Math.max(1, retryAfterSeconds) * 1000);
  }
}
