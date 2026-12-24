/**
 * Per-TMS-key request budget. Live: 30 requests per window, 429 + integer
 * Retry-After, 5xx count toward the budget. Operating target: 20/min (Stage 2).
 *
 * Reserve-and-return: callers ask for a slot and receive the time they may
 * send; the Durable Object never holds requests open.
 *
 * Invariant (exact, by construction): a slot at integer ms t is granted only if
 * EVERY window [s, s + W) that contains t holds fewer than `limit` reservations
 * (and fewer than the priority cap of the requester's priority). Windows not
 * containing t are unchanged, so no window ever exceeds `limit`.
 * Unlike a +/-W span check, future reservations booked by background work do
 * not block an earlier free slot in the current window.
 *
 * Search: the earliest feasible t is either max(now, pausedUntil) or r.t + W for
 * some reservation r (feasibility can only appear when a reservation leaves a
 * window on the left), so only those candidates are tried.
 *
 * Priorities (no starvation either way):
 *  - background (polling) may hold at most limit - interactiveReserve per window,
 *    so customers always have `interactiveReserve` slots;
 *  - interactive may hold at most limit - backgroundFloor per window, so polling
 *    and reconciliation always progress.
 */
export type Priority = "interactive" | "background";

export interface SlotLimiterConfig {
  limit: number;
  windowMs: number;
  interactiveReserve: number;
  /** Slots per window interactive traffic can never take from background. Default 0. */
  backgroundFloor?: number;
}

interface Reservation {
  t: number;
  p: Priority;
}

export interface SlotLimiterState {
  reservations: Array<number | Reservation>;
  pausedUntil: number;
}

export class SlotLimiter {
  private reservations: Reservation[] = [];
  private pausedUntil = 0;

  constructor(private readonly cfg: SlotLimiterConfig) {
    const floor = cfg.backgroundFloor ?? 0;
    if (cfg.interactiveReserve >= cfg.limit) throw new Error("interactiveReserve must be < limit");
    if (floor >= cfg.limit || floor < 0) throw new Error("backgroundFloor must be in [0, limit)");
  }

  static fromState(cfg: SlotLimiterConfig, s: SlotLimiterState): SlotLimiter {
    const l = new SlotLimiter(cfg);
    // Stage 1 stored bare timestamps (interactive was the only safe assumption).
    l.reservations = s.reservations.map((r) => (typeof r === "number" ? { t: r, p: "interactive" as Priority } : r)).sort((a, b) => a.t - b.t);
    l.pausedUntil = s.pausedUntil;
    return l;
  }

  toState(): SlotLimiterState {
    return { reservations: this.reservations.map((r) => ({ ...r })), pausedUntil: this.pausedUntil };
  }

  get pausedUntilMs(): number {
    return this.pausedUntil;
  }

  pauseUntil(t: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, t);
  }

  /**
   * Books the earliest feasible slot. With `maxWaitMs`, a slot later than
   * now + maxWaitMs is NOT booked (granted=false) so the caller can defer
   * instead of holding a Worker invocation open.
   */
  reserve(now: number, priority: Priority, maxWaitMs = Number.POSITIVE_INFINITY): { at: number; waitMs: number; granted: boolean } {
    const W = this.cfg.windowMs;
    const prioCap = priority === "interactive" ? this.cfg.limit - (this.cfg.backgroundFloor ?? 0) : this.cfg.limit - this.cfg.interactiveReserve;
    now = Math.ceil(now);
    this.reservations = this.reservations.filter((r) => r.t > now - W);
    const base = Math.max(now, Math.ceil(this.pausedUntil));
    const candidates = [base, ...this.reservations.map((r) => r.t + W).filter((c) => c > base)].sort((a, b) => a - b);
    let at = -1;
    for (const t of candidates) {
      if (this.maxWindowCount(t, null) < this.cfg.limit && this.maxWindowCount(t, priority) < prioCap) {
        at = t;
        break;
      }
    }
    // Unreachable: the last candidate lies beyond every reservation's window.
    if (at < 0) throw new Error("SlotLimiter: no feasible slot");
    if (at - now > maxWaitMs) return { at, waitMs: at - now, granted: false };
    this.reservations.push({ t: at, p: priority });
    this.reservations.sort((a, b) => a.t - b.t);
    return { at, waitMs: at - now, granted: true };
  }

  /** Max number of (matching) reservations in any window [s, s + W) containing t. */
  private maxWindowCount(t: number, priority: Priority | null): number {
    const W = this.cfg.windowMs;
    const rel = this.reservations.filter((r) => r.t > t - W && r.t < t + W && (priority === null || r.p === priority));
    if (rel.length === 0) return 0;
    // The count is piecewise constant in s; it changes only at r.t + 1 (r leaves)
    // and r.t - W + 1 (r enters). Check s = t - W + 1 and every breakpoint in range.
    const lo = t - W + 1;
    const starts = new Set<number>([lo]);
    for (const r of rel) {
      for (const s of [r.t + 1, r.t - W + 1]) if (s >= lo && s <= t) starts.add(s);
    }
    let best = 0;
    for (const s of starts) {
      let n = 0;
      for (const r of rel) if (r.t >= s && r.t < s + W) n++;
      if (n > best) best = n;
    }
    return best;
  }
}
