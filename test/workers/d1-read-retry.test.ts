import { describe, expect, it } from "vitest";
import { withReadRetry } from "../../src/worker/db/read-retry";
import { app, book, caller, conv, cookieOf, demoCase, e, enter, message, tmsEvents, used } from "./support/guest-rig";

const BUSY = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";

/** The real local D1, whose first `fails` calls matching `on` fail: refused, or (`stored`) done but answered with an error. */
function flaky(on: RegExp, fails: number | "every other", error = BUSY, stored = false) {
  const seen = { calls: 0 };
  const inner = new WeakMap<object, { s: D1PreparedStatement; sql: string }>();
  const gate = <T>(sql: string, run: () => Promise<T>): Promise<T> => {
    if (!on.test(sql)) return run();
    if (++seen.calls > (fails === "every other" ? Infinity : fails) || (fails === "every other" && seen.calls % 2 === 0)) return run();
    return (stored ? run().then(() => undefined) : Promise.resolve()).then(() => Promise.reject(new Error(error)));
  };
  const stmt = (s: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const o = { bind: (...a: unknown[]) => stmt(s.bind(...a), sql), first: () => gate(sql, () => s.first()), all: () => gate(sql, () => s.all()), run: () => gate(sql, () => s.run()) } as unknown as D1PreparedStatement;
    inner.set(o, { s, sql });
    return o;
  };
  const db = { prepare: (sql: string) => stmt(e.DB.prepare(sql), sql), batch: (l: D1PreparedStatement[]) => gate(l.map((x) => inner.get(x)!.sql).join(";"), () => e.DB.batch(l.map((x) => inner.get(x)!.s))) } as unknown as D1Database;
  return { db, seen };
}

describe("database overload", () => {
  const waits: number[] = [];
  const wait = async (ms: number) => void waits.push(ms);

  it("repeats a refused read with growing pauses, and gives up after five tries", async () => {
    waits.length = 0;
    const f = flaky(/SELECT/, 3);
    expect(await withReadRetry(f.db, wait).prepare("SELECT ? AS n").bind(7).first()).toEqual({ n: 7 });
    expect(f.seen.calls).toBe(4);
    [400, 800, 1_600].forEach((max, i) => { expect(waits[i]).toBeLessThanOrEqual(max); expect(waits[i]).toBeGreaterThanOrEqual(max / 2); });
    const g = flaky(/SELECT/, 99);
    await expect(withReadRetry(g.db, wait).prepare("SELECT 1").all()).rejects.toThrow(/overloaded/);
    expect(g.seen.calls).toBe(5);
  });

  it("repeats a batch only when every statement in it reads", async () => {
    const f = flaky(/SELECT/, 1);
    const db = withReadRetry(f.db, wait);
    expect((await db.batch([db.prepare("SELECT 1 AS a"), db.prepare("SELECT 2 AS b")])).map((r) => r.results)).toEqual([[{ a: 1 }], [{ b: 2 }]]);
    expect(f.seen.calls).toBe(2);
    const g = flaky(/UPDATE/, 1);
    const mixed = withReadRetry(g.db, wait);
    await expect(mixed.batch([mixed.prepare("SELECT 1"), mixed.prepare("UPDATE users SET role = role")])).rejects.toThrow(/overloaded/);
    expect(g.seen.calls).toBe(1);
  });

  it("never repeats a write, nor a read that failed for another reason", async () => {
    for (const sql of ["UPDATE users SET role = role", "INSERT INTO tenants (id) VALUES ('x')", "DELETE FROM users WHERE id = 'x'", "WITH a AS (SELECT 1) UPDATE users SET role = role"]) {
      const f = flaky(/./, 1);
      await expect(withReadRetry(f.db, wait).prepare(sql).run()).rejects.toThrow(/overloaded/);
      expect(f.seen.calls).toBe(1);
    }
    const g = flaky(/./, 1, "D1_ERROR: no such table: x: SQLITE_ERROR");
    await expect(withReadRetry(g.db, wait).prepare("SELECT 1").first()).rejects.toThrow(/no such table/);
    expect(g.seen.calls).toBe(1);
  });

  it("sends reads asked for together as one batch, each with its own answer", async () => {
    const sizes: number[] = [];
    const counted = new Proxy(e.DB, { get: (t, k) => (k === "batch" ? (l: D1PreparedStatement[]) => (sizes.push(l.length), t.batch(l)) : (Reflect.get(t, k) as () => unknown).bind(t)) });
    const db = withReadRetry(counted, wait);
    const got = await Promise.all([db.prepare("SELECT 1 AS a").first(), db.prepare("SELECT 2 AS b").all(), db.prepare("SELECT 3 AS c WHERE 0").first()]);
    expect([got[0], got[1].results, got[2], sizes]).toEqual([{ a: 1 }, [{ b: 2 }], null, [3]]);
    await expect(Promise.all([db.prepare("SELECT 1").first(), db.prepare("SELECT * FROM nothing_here").all()])).rejects.toThrow(/no such table/);
  });

  it("the console answers a short overload normally, and one that lasts with DATABASE_BUSY", async () => {
    const res = await enter();
    const guest = caller(cookieOf(res));
    const read = flaky(/FROM ndr_cases/, 1);
    expect((await guest("GET", "/cases", undefined, { ...e, DB: read.db })).status).toBe(200);
    expect(read.seen.calls).toBe(2);
    // The new session's own rows are written once only.
    const write = flaky(/INSERT INTO users/, 1);
    const refused = await enter({ e: { ...e, DB: write.db } });
    expect([refused.status, refused.headers.get("retry-after"), ((await refused.json()) as { error: { code: string } }).error.code]).toEqual([503, "10", "DATABASE_BUSY"]);
    expect([write.seen.calls, refused.headers.get("set-cookie")]).toEqual([1, null]);
  });

  // The dangerous case: the write was stored, and only its answer was lost. Then the same for a refused one.
  it.each([["stored", true], ["refused", false]])("a change whose first try was %s but failed happens exactly once", async (_name, stored) => {
    const c = await demoCase();
    const guest = caller(cookieOf(await enter()));
    const count = async (sql: string, ...b: unknown[]) => (await e.DB.prepare(sql).bind(...b).first<{ n: number }>())!.n;
    const events = (type: string) => count("SELECT COUNT(*) AS n FROM shipment_timeline WHERE case_id = ? AND event_type = ?", c.caseId, type);
    const on = (sql: RegExp) => {
      const f = flaky(sql, 1, BUSY, stored);
      return { ...e, DB: f.db, seen: f.seen };
    };

    const take = on(/takeover_prior_state = state/);
    expect((await guest("POST", `/conversations/${c.id}/takeover`, {}, take)).status).toBe(200);
    expect([take.seen.calls > 0, (await conv(c.id))!.state, await events("takeover_started")]).toEqual([true, "human_takeover", 1]);
    const lock = await e.CONVERSATION_ACTOR.get(e.CONVERSATION_ACTOR.idFromName(c.id)).lockState();
    expect(JSON.stringify(lock)).toContain("gst_");

    const send = on(/INSERT INTO messages/);
    expect((await guest("POST", `/conversations/${c.id}/messages`, message("one note"), send)).status).toBe(200);
    expect([send.seen.calls, await count("SELECT COUNT(*) AS n FROM messages WHERE conversation_id = ? AND sender = 'operator'", c.id)]).toEqual([stored ? 1 : 2, 1]); // a stored one is found, not sent again

    const claim = on(/^INSERT INTO audit_events[^;]*$/);
    const booked = await guest("POST", `/cases/${c.caseId}/actions`, book(), claim);
    expect([booked.status, booked.body.outcome]).toEqual([200, "verified"]);
    expect((await tmsEvents(c.awb)).filter((x) => /reattempt/i.test(x))).toHaveLength(1);
    expect(await events("action_verified")).toBe(1);

    const free = on(/takeover_released/);
    expect((await guest("POST", `/conversations/${c.id}/release`, {}, free)).status).toBe(200);
    expect([(await conv(c.id))!.holder, await events("takeover_released")]).toEqual([null, 1]);
  });

  it.each([["stored", true], ["refused", false]])("a booking writes to the TMS once when every ledger write is %s but fails first", async (_name, stored) => {
    const c = await demoCase();
    const guest = caller(cookieOf(await enter()));
    await guest("POST", `/conversations/${c.id}/takeover`, {});
    const ledger = flaky(/^(INSERT INTO|UPDATE) shipment_actions/, "every other", BUSY, stored);
    expect((await guest("POST", `/cases/${c.caseId}/actions`, book(), { ...e, DB: ledger.db })).body.outcome).toBe("verified");
    expect(ledger.seen.calls).toBeGreaterThan(5);
    expect((await tmsEvents(c.awb)).filter((x) => /reattempt/i.test(x))).toHaveLength(1);
    const rows = (await e.DB.prepare("SELECT status, attempts, json_array_length(attempts_json) AS log FROM shipment_actions WHERE case_id = ?").bind(c.caseId).all()).results;
    expect(rows).toEqual([{ status: "verified", attempts: 1, log: 1 }]);
  }, 30_000);

  it("the outcome of a booking is recorded once when its last write is repeated", async () => {
    const c = await demoCase();
    const guest = caller(cookieOf(await enter()));
    await guest("POST", `/conversations/${c.id}/takeover`, {});
    const last = flaky(/INSERT INTO shipment_timeline[^;]*;INSERT INTO audit_events/, 1, BUSY, true);
    const b = book();
    expect((await guest("POST", `/cases/${c.caseId}/actions`, b, { ...e, DB: last.db })).body.outcome).toBe("verified");
    expect(last.seen.calls).toBe(2);
    const n = await e.DB.prepare("SELECT (SELECT COUNT(*) FROM audit_events WHERE target_id = ?1 AND action = 'console.action_completed') AS audits, (SELECT COUNT(*) FROM shipment_timeline WHERE case_id = ?1 AND event_type = 'action_verified') AS events").bind(c.caseId).first();
    expect(n).toEqual({ audits: 1, events: 1 });
    expect((await guest("POST", `/cases/${c.caseId}/actions`, b)).body.outcome).toBe("verified"); // replayed, not repeated
    expect((await tmsEvents(c.awb)).filter((x) => /reattempt/i.test(x))).toHaveLength(1);
  });

  it("a database error that is not overload stays an internal error", async () => {
    const f = flaky(/tenants|credentials/, 99, "D1_ERROR: no such table: x");
    const res = await app.request("/api/demo/chats", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "CUSTOMER_NOT_REACHABLE", language: "en" }) }, { ...e, DB: f.db });
    expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([500, "INTERNAL"]);
  });

  it("a guest's allowance is given back when their first change cannot be put on record", async () => {
    const c = await demoCase();
    const res = await enter();
    const { id } = ((await res.json()) as { operator: { id: string } }).operator;
    const f = flaky(/^INSERT INTO audit_events[^;]*$/, 1, "D1_ERROR: disk I/O error");
    expect((await caller(cookieOf(res))("POST", `/conversations/${c.id}/takeover`, {}, { ...e, DB: f.db })).status).toBe(500);
    expect([f.seen.calls, await used(`changes:${id}`), (await conv(c.id))!.holder]).toEqual([1, 0, null]);
  });

  // It once read every message of the tenant for every case: 1.6 million rows a call at 500 cases, which stopped D1 for everybody.
  it("metrics look up only the messages of each case", async () => {
    await demoCase();
    const sql: [string, unknown[]][] = [];
    const spy = new Proxy(e.DB, {
      get: (t, k) => {
        if (k !== "prepare") return (Reflect.get(t, k) as () => unknown).bind(t);
        return (q: string) => new Proxy(t.prepare(q), { get: (st, m) => (m === "bind" ? (...b: unknown[]) => (sql.push([q, b]), st.bind(...b)) : (Reflect.get(st, m) as () => unknown).bind(st)) });
      },
    });
    expect((await caller(cookieOf(await enter()))("GET", "/metrics", undefined, { ...e, DB: spy })).status).toBe(200);
    const [q, b] = sql.find(([x]) => x.includes("JOIN messages m"))!;
    const plan = (await e.DB.prepare(`EXPLAIN QUERY PLAN ${q}`).bind(...b).all<{ detail: string }>()).results.map((r) => r.detail).filter((d) => /^(SEARCH|SCAN) m\b/.test(d));
    expect(plan.length).toBeGreaterThan(0);
    for (const step of plan) expect(step).toContain("conversation_id=?");
  });
});
