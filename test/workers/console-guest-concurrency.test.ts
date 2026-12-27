/** Many independent visitors at once: legitimate work succeeds. Real routes, D1, Durable Objects and simulated TMS. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DEMO_TENANT_ID } from "../../src/worker/config/tenants";
import { book, caller, conv, cookieOf, demoCase, enter, guest, message, newIp, tmsEvents, used } from "./support/guest-rig";

type DemoCase = Awaited<ReturnType<typeof demoCase>>;
const times = <T>(n: number, f: (i: number) => T | Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => f(i)));
const guestRows = async () => (await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE substr(id, 1, 4) = 'gst_'").first<{ n: number }>())!.n;
const statuses = (rs: { status: number }[]) => rs.reduce<Record<number, number>>((m, r) => ((m[r.status] = (m[r.status] ?? 0) + 1), m), {});

// Hundreds of real requests through local D1 take longer than the default five seconds.
describe("concurrent guests", { timeout: 90_000 }, () => {
  it("50 new sessions at once from one shared network", async () => {
    const ip = newIp();
    const res = await times(50, () => enter({ ip }));
    expect(statuses(res)).toEqual({ 200: 50 });
    expect(new Set(res.map(cookieOf)).size).toBe(50);
  });

  it("100 sessions at once across 20 networks, each its own guest", async () => {
    const ips = Array.from({ length: 20 }, newIp);
    const guests = await times(100, (i) => guest(ips[i % 20]));
    expect(new Set(guests.map((g) => g.id)).size).toBe(100);
    const me = await Promise.all(guests.map((g) => g.call("GET", "/me")));
    expect(me.map((m) => m.body.operator.id)).toEqual(guests.map((g) => g.id));
  });

  it("50 guests on one network each work their own case at once, without touching each other's", async () => {
    const ip = newIp();
    const cases: DemoCase[] = [];
    for (let i = 0; i < 50; i += 10) cases.push(...(await times(10, () => demoCase())));
    const guests = await times(50, () => guest(ip));
    const seen: { status: number }[] = [];
    const started = Date.now();
    await times(50, async (i) => {
      const [g, c] = [guests[i]!, cases[i]!];
      const ok = async (m: string, p: string, b?: unknown) => {
        const r = await g.call(m, p, b);
        seen.push(r);
        expect(r.status, `${m} ${p} ${JSON.stringify(r.body.error ?? "")}`).toBe(200);
        return r.body;
      };
      await Promise.all([ok("GET", "/me"), ok("GET", "/cases"), ok("GET", "/brands"), ok("GET", "/metrics"), ok("GET", `/cases/${c.caseId}`)]);
      await ok("POST", `/conversations/${c.id}/takeover`);
      await ok("POST", `/conversations/${c.id}/messages`, message(`note from guest number ${i} end`));
      expect(await ok("POST", `/cases/${c.caseId}/actions`, book())).toMatchObject({ outcome: "verified" });
      const view = await ok("GET", `/cases/${c.caseId}`);
      const notes = view.conversations[0].messages.filter((m: any) => m.sender === "operator").map((m: any) => m.text);
      expect(notes).toEqual([`note from guest number ${i} end`]);
      expect(view.conversations[0].takeoverBy).toBe(g.id);
      await ok("POST", `/conversations/${c.id}/release`);
    });
    console.log(`workflow: ${seen.length} requests in ${Date.now() - started} ms (local)`);
    expect(seen).toHaveLength(500);
    for (const c of cases) expect(await conv(c.id)).toEqual({ state: "verified_closed", holder: null });
    for (const c of cases) expect((await tmsEvents(c.awb)).filter((x) => x === "REATTEMPT_SCHEDULED")).toHaveLength(1);
    for (const g of guests) expect(await used(`changes:${g.id}`)).toBe(4);
    const elsewhere = await env.DB.prepare("SELECT COUNT(*) AS n FROM shipment_actions WHERE tenant_id <> ?").bind(DEMO_TENANT_ID).first<{ n: number }>();
    expect(elsewhere!.n).toBe(0);
  });

  it("a burst of 600 requests fired together by 40 guests is served in full", async () => {
    const cases: DemoCase[] = [];
    for (let i = 0; i < 40; i += 10) cases.push(...(await times(10, () => demoCase())));
    const guests = await times(40, () => guest());
    expect(statuses(await times(40, (i) => guests[i]!.call("POST", `/conversations/${cases[i]!.id}/takeover`)))).toEqual({ 200: 40 });
    // Per guest at the same moment: 11 reads and 4 changes. Nobody waits for anybody.
    const res = await Promise.all(
      guests.flatMap((g, i) => [
        ...Array.from({ length: 8 }, () => g.call("GET", "/me")),
        g.call("GET", "/cases"), g.call("GET", "/brands"), g.call("GET", `/cases/${cases[i]!.caseId}`),
        ...[1, 2, 3].map((n) => g.call("POST", `/conversations/${cases[i]!.id}/messages`, message(`burst ${i} ${n}`))),
        g.call("POST", `/cases/${cases[i]!.caseId}/actions`, { requestId: crypto.randomUUID(), action: { type: "payment_mode" } }),
      ]),
    );
    expect(res).toHaveLength(600);
    expect(statuses(res)).toEqual({ 200: 600 });
    const stored = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE sender = 'operator' AND conversation_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(cases.map((c) => c.id))).first<{ n: number }>();
    expect(stored!.n).toBe(120);
  });

  it("20 guests take over one conversation at once: one owner, and only they paid", async () => {
    const c = await demoCase();
    const guests = await times(20, () => guest());
    const res = await Promise.all(guests.map((g) => g.call("POST", `/conversations/${c.id}/takeover`)));
    expect(statuses(res)).toEqual({ 200: 1, 409: 19 });
    const winner = guests[res.findIndex((r) => r.status === 200)]!;
    expect((await conv(c.id))!.holder).toBe(winner.id);
    for (const g of guests) expect(await used(`changes:${g.id}`)).toBe(g === winner ? 1 : 0);
  });

  it("10 identical bookings at once: one TMS write, one place used", async () => {
    const [c, g] = [await demoCase(), await guest()];
    await g.call("POST", `/conversations/${c.id}/takeover`);
    const same = book();
    const res = await times(10, () => g.call("POST", `/cases/${c.caseId}/actions`, same));
    expect(res.filter((r) => r.body.outcome === "verified").length).toBeGreaterThanOrEqual(1);
    for (const r of res) expect(r.body.outcome ?? r.body.error.code).toMatch(/^(verified|DUPLICATE_REQUEST)$/);
    expect((await tmsEvents(c.awb)).filter((x) => x === "REATTEMPT_SCHEDULED")).toHaveLength(1);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM shipment_actions WHERE awb = ?").bind(c.awb).first<{ n: number }>())!.n).toBe(1);
    expect(await used(`changes:${g.id}`)).toBe(2);
  });

  it("refreshing and opening tabs reuses the guest: no record, no session place", async () => {
    const g = await guest();
    const [rows, places] = [await guestRows(), await used("sessions:all")];
    const res = await times<{ status: number }>(30, (i) => (i % 2 ? enter({ cookie: g.cookie }) : caller(g.cookie)("GET", "/me")));
    for (const r of res) expect(r.status).toBe(200);
    const again = await enter({ cookie: g.cookie });
    expect(((await again.json()) as { operator: { id: string } }).operator.id).toBe(g.id);
    expect(again.headers.get("set-cookie")).toBeNull();
    expect([await guestRows(), await used("sessions:all")]).toEqual([rows, places]);
  });
});
