/**
 * D1 answers one request at a time and refuses work for a few seconds when too many arrive at once.
 *
 *  - Reads asked for in the same moment (Promise.all) travel together, as one batch.
 *  - A refused read has no effect, so it is asked again after a growing, random pause.
 *  - A write is not repeated: after an error nobody knows whether it was stored. The exception is a caller that uses
 *    `safeToRepeat`, for a write whose own conditions (a version, an unused request id) make a second run do nothing.
 */
const TRANSIENT = /overloaded|Network connection lost|object to be reset|Internal error in D1/i;
const PAUSES_MS = [400, 800, 1_600, 3_200];
export const BUSY_RETRY_SECONDS = 10; // the period D1 measures

function textOf(e: unknown): string {
  const parts: string[] = [];
  for (let cur = e, i = 0; i < 3 && cur instanceof Error; i++, cur = cur.cause) parts.push(cur.message);
  return parts.join(" | ");
}
export const isDatabaseBusy = (e: unknown): boolean => TRANSIENT.test(textOf(e)) && /D1/.test(textOf(e));

const isRead = (sql: string) => /^\s*SELECT\b/i.test(sql);
const pause = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Only for work that changes nothing when it runs again. `onRepeat`: an earlier try may have been stored. */
export async function safeToRepeat<T>(run: () => Promise<T>, onRepeat?: () => void, wait: (ms: number) => Promise<void> = pause): Promise<T> {
  for (const ms of PAUSES_MS) {
    try {
      return await run();
    } catch (e) {
      if (!isDatabaseBusy(e)) throw e;
    }
    onRepeat?.();
    await wait(ms * (0.5 + Math.random() / 2));
  }
  return run();
}

interface Waiting {
  stmt: D1PreparedStatement;
  done: (r: D1Result) => void;
  failed: (e: unknown) => void;
}

export function withReadRetry(db: D1Database, wait: (ms: number) => Promise<void> = pause): D1Database {
  const again = <T>(run: () => Promise<T>) => safeToRepeat(run, undefined, wait);
  let queue: Waiting[] = [];
  const flush = () => {
    const now = queue;
    queue = [];
    again(async () => (now.length === 1 ? [await now[0]!.stmt.all()] : db.batch(now.map((w) => w.stmt)))).then(
      (rs) => now.forEach((w, i) => w.done(rs[i]!)),
      (e: unknown) => now.forEach((w) => w.failed(e)),
    );
  };
  const read = (stmt: D1PreparedStatement) =>
    new Promise<D1Result>((done, failed) => {
      if (queue.push({ stmt, done, failed }) === 1) queueMicrotask(flush);
    });
  const original = new WeakMap<object, { stmt: D1PreparedStatement; reads: boolean }>();
  const wrap = (stmt: D1PreparedStatement, reads: boolean): D1PreparedStatement => {
    const w = new Proxy(stmt, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (typeof v !== "function") return v;
        if (k === "bind") return (...a: unknown[]) => wrap(t.bind(...a), reads);
        const call = (...a: unknown[]) => v.apply(t, a) as Promise<unknown>;
        if (!reads) return call;
        if (k === "all") return () => read(t);
        if (k === "first") return async (column?: string) => (column === undefined ? ((await read(t)).results[0] ?? null) : again(() => call(column)));
        return k === "raw" || k === "run" ? (...a: unknown[]) => again(() => call(...a)) : call;
      },
    });
    original.set(w, { stmt, reads });
    return w;
  };
  return new Proxy(db, {
    get(t, k) {
      if (k === "prepare") return (sql: string) => wrap(t.prepare(sql), isRead(sql));
      if (k === "batch")
        return (list: D1PreparedStatement[]) => {
          const known = list.map((s) => original.get(s) ?? { stmt: s, reads: false });
          const run = () => t.batch(known.map((x) => x.stmt));
          return known.length > 0 && known.every((x) => x.reads) ? again(run) : run();
        };
      const v = Reflect.get(t, k) as unknown;
      return typeof v === "function" ? (v.bind(t) as unknown) : v;
    },
  });
}
