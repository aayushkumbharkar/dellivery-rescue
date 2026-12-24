/**
 * Per-TMS-key request budget (live: 30/window, 429 + integer Retry-After,
 * 5xx count toward the budget). Operating target 24/min.
 *
 * Reserve-and-return: callers ask for a slot and receive the time they may
 * send; the Durable Object never holds requests open (keeps DO duration cost low).
 * Priorities: background (polling) may not use the last `interactiveReserve`
 * slots of a window, which are kept for customer-facing writes/verifications.
 */
export type Priority = "interactive" | "background";

export interface SlotLimiterConfig {
  limit: number;
  windowMs: number;
  interactiveReserve: number;
}

export interface SlotLimiterState {
  reservations: number[];
  pausedUntil: number;
}

export class SlotLimiter {
  private reservations: number[] = [];
  private pausedUntil = 0;

  constructor(private readonly cfg: SlotLimiterConfig) {
    if (cfg.interactiveReserve >= cfg.limit) throw new Error("interactiveReserve must be < limit");
  }

  static fromState(cfg: SlotLimiterConfig, s: SlotLimiterState): SlotLimiter {
    const l = new SlotLimiter(cfg);
    l.reservations = [...s.reservations].sort((a, b) => a - b);
    l.pausedUntil = s.pausedUntil;
    return l;
  }

  toState(): SlotLimiterState {
    return { reservations: [...this.reservations], pausedUntil: this.pausedUntil };
  }

  pauseUntil(t: number): void {
    this.pausedUntil = Math.max(this.pausedUntil, t);
  }

  reserve(now: number, priority: Priority): { at: number; waitMs: number } {
    const cap = priority === "interactive" ? this.cfg.limit : this.cfg.limit - this.cfg.interactiveReserve;
    this.reservations = this.reservations.filter((t) => t > now - this.cfg.windowMs);
    let t = Math.max(now, this.pausedUntil);
    // Find the earliest t where fewer than `cap` reservations fall in (t - window, t].
    for (;;) {
      const inWindow = this.reservations.filter((r) => r > t - this.cfg.windowMs && r <= t);
      // Also count reservations already booked after t inside the next window (they constrain later slots).
      const ahead = this.reservations.filter((r) => r > t && r < t + this.cfg.windowMs);
      if (inWindow.length < cap && inWindow.length + ahead.length < this.cfg.limit) break;
      const window = [...inWindow, ...ahead].sort((a, b) => a - b);
      t = window[0]! + this.cfg.windowMs;
    }
    this.reservations.push(t);
    this.reservations.sort((a, b) => a - b);
    return { at: t, waitMs: t - now };
  }
}
