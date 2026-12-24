/**
 * Deterministic virtual clock for concurrency tests: `sleep(ms)` parks the caller
 * until `run()` advances virtual time to its deadline. No real waiting, no
 * dependence on real timers or random failures.
 */
export class VirtualClock {
  t: number;
  private timers: { at: number; seq: number; resolve: () => void }[] = [];
  private seq = 0;
  readonly sleeps: number[] = [];

  constructor(start = 0) {
    this.t = start;
  }

  now = (): number => this.t;

  sleep = (ms: number): Promise<void> => {
    this.sleeps.push(ms);
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.timers.push({ at: this.t + ms, seq: this.seq++, resolve });
    });
  };

  /** Drives virtual time until `p` settles. */
  async run<T>(p: Promise<T>): Promise<T> {
    let done = false;
    p.then(
      () => (done = true),
      () => (done = true),
    );
    for (let guard = 0; guard < 1_000_000; guard++) {
      await flush();
      if (done) return p;
      if (this.timers.length === 0) {
        await flush();
        if (done) return p;
        if (this.timers.length === 0) throw new Error("VirtualClock: deadlock (no timers, promise pending)");
      }
      this.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.timers.shift()!;
      this.t = Math.max(this.t, next.at);
      next.resolve();
    }
    throw new Error("VirtualClock: too many steps");
  }
}

function flush(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

/** Largest number of timestamps inside any half-open window [t, t + windowMs). */
export function maxInWindow(times: readonly number[], windowMs: number): number {
  const s = [...times].sort((a, b) => a - b);
  let best = 0;
  let j = 0;
  for (let i = 0; i < s.length; i++) {
    while (s[i]! - s[j]! >= windowMs) j++;
    best = Math.max(best, i - j + 1);
  }
  return best;
}
