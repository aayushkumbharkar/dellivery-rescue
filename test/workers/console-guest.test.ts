/** Guest mode of the Ops console: temporary, limited to the demo tenant, simulated TMS only. */
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEMO_TENANT_ID, DEMO_TMS_KEY } from "../../src/worker/config/tenants";
import { provisionOperator, signSession, SESSION_COOKIE } from "../../src/worker/console/auth";
import { purgeUnusedGuests, sweepGuestTakeovers } from "../../src/worker/console/guest";
import { GUEST_LIMITS } from "../../src/worker/console/guest-limits";
import { GUEST_TTL_MS } from "../../src/worker/console/guest-rules";
import { CredentialTenantConflictError } from "../../src/worker/db/tms-credential-store";
import type { AppEnv } from "../../src/worker/env";
import { runScheduled } from "../../src/worker/jobs/scheduled";
import { credentialStore, ensureTenant } from "../../src/worker/tms/client-factory";
import { encryptField, tmsKeyFingerprint } from "../../src/domain/privacy/crypto";
import { consoleRig } from "./support/console-rig";
import { app, book, caller, clear, clock, conv, cookieOf, demoCase, e, enter, fill, guest, logs, newIp, overwrite, time, used } from "./support/guest-rig";

const off = { ...e, DEMO_ENABLED: "false" };

const network = vi.fn(() => Promise.reject(new Error("no network in the demo")));
beforeEach(() => {
  time.offset = 0;
  network.mockClear();
  vi.stubGlobal("fetch", network);
});
afterEach(() => {
  expect(network).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

describe("guest session", () => {
  it("creates a temporary ops_agent of the demo tenant, returns no secret and logs no address", async () => {
    logs.length = 0;
    const res = await enter({ ip: "203.0.113.77" });
    expect(res.status).toBe(200);
    const text = await res.text();
    const { operator } = JSON.parse(text);
    expect(operator).toEqual({ id: expect.stringMatching(/^gst_[0-9a-f]{32}$/), displayName: "Demo guest", role: "ops_agent", demo: true, guest: true });
    const set = res.headers.get("set-cookie")!;
    for (const part of [/HttpOnly/, /Secure/, /SameSite=Strict/, /Path=\/api\/console/, /Max-Age=7200/]) expect(set).toMatch(part);
    expect(text).not.toContain(cookieOf(res).split("=")[1]!);
    expect(text).not.toContain("drk_");
    expect(await env.DB.prepare("SELECT tenant_id, role FROM users WHERE id = ?").bind(operator.id).first()).toEqual({ tenant_id: DEMO_TENANT_ID, role: "ops_agent" });
    expect(logs.join("\n")).toContain("console_guest_started");
    expect(logs.join("\n")).not.toContain("203.0.113.77");
    expect((await caller(cookieOf(res))("GET", "/me")).body.operator).toEqual(operator);
  });

  it("ends after two hours, even with a session token that claims to last longer", async () => {
    const g = await guest();
    const long = await signSession(e.OPERATOR_SESSION_SECRET!, { userId: g.id, tenantId: DEMO_TENANT_ID, epoch: 0, expiresAt: Date.now() + 100 * GUEST_TTL_MS });
    time.offset = GUEST_TTL_MS - 60_000;
    expect((await g.call("GET", "/me")).status).toBe(200);
    time.offset = GUEST_TTL_MS + 1_000;
    expect((await g.call("GET", "/me")).status).toBe(401);
    expect((await caller(`${SESSION_COOKIE}=${long}`)("GET", "/me")).status).toBe(401);
  });

  it("each visitor is independent: one sign-out leaves the others signed in", async () => {
    const [a, b] = [await guest(), await guest()];
    expect(a.id).not.toBe(b.id);
    expect((await a.call("POST", "/logout")).status).toBe(200);
    expect((await a.call("GET", "/me")).status).toBe(401);
    expect((await b.call("GET", "/me")).status).toBe(200);
  });

  it("DEMO_ENABLED other than true refuses new guests and every request of existing ones", async () => {
    const g = await guest();
    for (const on of [off, { ...e, DEMO_ENABLED: undefined }, { ...e, DEMO_ENABLED: "TRUE" }] as AppEnv[]) {
      const res = await enter({ e: on });
      expect(res.status).toBe(404);
      expect(res.headers.get("set-cookie")).toBeNull();
      for (const [m, p] of [["GET", "/me"], ["GET", "/cases"], ["GET", "/metrics"], ["POST", "/conversations/x/takeover"], ["POST", "/logout"]] as const) expect((await g.call(m, p, {}, on)).status, p).toBe(401);
    }
    expect((await g.call("GET", "/me")).status).toBe(200);
  });

  it("ignores a tenant, role or identity in the request and in a forged cookie", async () => {
    const real = await consoleRig();
    const res = await enter({
      body: { tenantId: real.tenant, tenant_id: real.tenant, role: "admin", id: real.operator.userId, userId: real.operator.userId, accessKey: "x" },
      headers: { "x-tenant-id": real.tenant, "x-role": "admin", "x-operator-id": real.operator.userId },
    });
    const { operator } = (await res.json()) as any;
    expect(operator).toMatchObject({ role: "ops_agent", demo: true, guest: true });
    expect(operator.id).toMatch(/^gst_/);
    const g = { cookie: cookieOf(res), call: caller(cookieOf(res)) };
    expect((await g.call("GET", `/cases?tenantId=${real.tenant}`)).status).toBe(400);
    expect((await g.call("GET", "/me", undefined, e, { "x-role": "admin", "x-tenant-id": real.tenant })).body.operator).toEqual(operator);
    // The payload rewritten to another tenant, with the original signature.
    const [payload, sig] = g.cookie.split("=")[1]!.split(".");
    const claims = JSON.parse(atob(payload!.replaceAll("-", "+").replaceAll("_", "/")));
    const forged = btoa(JSON.stringify({ ...claims, t: real.tenant, u: real.operator.userId })).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    expect((await caller(`${SESSION_COOKIE}=${forged}.${sig}`)("GET", "/me")).status).toBe(401);
  });

  it("a guest record with another role or tenant is refused", async () => {
    const g = await guest();
    await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(g.id).run();
    expect((await g.call("GET", "/me")).status).toBe(401);
    const r = await consoleRig();
    const stray = await provisionOperator(env.DB, e.IDENTITY_HMAC_KEY!, { tenantId: r.tenant, email: `${crypto.randomUUID()}@x.test`, displayName: "Stray", role: "ops_agent", now: Date.now(), userId: `gst_${"a".repeat(32)}` });
    const token = await signSession(e.OPERATOR_SESSION_SECRET!, { userId: stray.userId, tenantId: r.tenant, epoch: 0, expiresAt: Date.now() + 60_000 });
    expect((await caller(`${SESSION_COOKIE}=${token}`)("GET", "/me")).status).toBe(401);
    // A guest has no usable access key either.
    const login = await app.request("/api/console/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accessKey: stray.accessKey }) }, e);
    expect(login.status).toBe(401);
  });

  it("keeps the CSRF and configuration checks, and never replaces a session that is still valid", async () => {
    expect((await enter({ headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await enter({ headers: { "content-type": "text/plain" } })).status).toBe(415);
    expect((await enter({ e: { ...e, OPERATOR_SESSION_SECRET: "short" } })).status).toBe(503);
    expect((await enter({ e: { ...e, GUEST_LIMITER: undefined } as unknown as AppEnv })).status).toBe(503); // no limiter, no guests
    const g = await guest();
    const again = await enter({ cookie: g.cookie });
    expect(((await again.json()) as any).operator.id).toBe(g.id);
    expect(again.headers.get("set-cookie")).toBeNull();
  });

  it("leaves the access-key login unchanged, with the demo on or off", async () => {
    await ensureTenant(env.DB, DEMO_TENANT_ID, "evaluator", "Demo (synthetic)", Date.now(), "DEMO_TENANT_ID");
    const op = await provisionOperator(env.DB, e.IDENTITY_HMAC_KEY!, { tenantId: DEMO_TENANT_ID, email: `${crypto.randomUUID()}@x.test`, displayName: "Real demo lead", role: "ops_lead", now: Date.now() - 30 * 86_400_000 });
    for (const on of [e, off]) {
      const res = await app.request("/api/console/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accessKey: op.accessKey }) }, on);
      expect(res.status).toBe(200);
      expect(res.headers.get("set-cookie")).toMatch(/Max-Age=28800/);
      expect(((await res.json()) as any).operator).toEqual({ id: op.userId, displayName: "Real demo lead", role: "ops_lead", demo: true });
      expect((await caller(cookieOf(res))("GET", "/cases", undefined, on)).status).toBe(200);
    }
    // Real operators have no guest action limit.
    const res = await app.request("/api/console/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ accessKey: op.accessKey }) }, e);
    const call = caller(cookieOf(res));
    for (let i = 0; i < GUEST_LIMITS.changesPerGuest[0]!.limit + 2; i++) expect((await call("POST", "/conversations/none/takeover")).status).toBe(404);
  });
});

describe("guest isolation", () => {
  it("reaches nothing of another tenant on any console route", async () => {
    const r = await consoleRig();
    const other = await r.opened();
    const g = await guest();
    expect((await g.call("GET", "/cases?pageSize=100")).body.cases.some((c: any) => c.id === other.caseId)).toBe(false);
    expect((await g.call("GET", `/cases?awb=${other.n.awb}`)).body).toMatchObject({ total: 0, cases: [] });
    expect((await g.call("GET", `/cases/${other.caseId}`)).status).toBe(404);
    const brand = (await env.DB.prepare("SELECT brand_id FROM ndr_cases c JOIN shipments s ON s.id = c.shipment_id WHERE c.id = ?").bind(other.caseId).first<{ brand_id: string }>())!.brand_id;
    expect((await g.call("GET", "/brands")).body.brands.some((b: any) => b.id === brand)).toBe(false);
    expect((await g.call("GET", `/metrics?brandId=${brand}`)).body.metrics.cases).toBe(0);
    for (const [path, body, status] of [
      [`/cases/${other.caseId}/actions`, book(), 404],
      [`/cases/${other.caseId}/actions`, { requestId: crypto.randomUUID(), action: { type: "opt_out" } }, 404],
      [`/conversations/${other.id}/takeover`, {}, 404],
      [`/conversations/${other.id}/release`, {}, 404],
      [`/conversations/${other.id}/messages`, { requestId: crypto.randomUUID(), text: "hello" }, 404],
      [`/cases/${other.caseId}/reveal`, { reason: "quality_review" }, 403],
      [`/cases/${other.caseId}/chat`, {}, 403],
      [`/conversations/${other.id}/link`, {}, 403],
    ] as const) expect((await g.call("POST", path, body)).status, path).toBe(status);
    expect(await conv(other.id)).toMatchObject({ state: "awaiting_reply", holder: null });
  });

  it("cannot reveal customer details or create a chat link in the demo tenant either", async () => {
    const c = await demoCase();
    const g = await guest();
    const view = await g.call("GET", `/cases/${c.caseId}`);
    expect(view.body.customer.masked).toBe(true);
    expect(JSON.stringify(view.body)).not.toMatch(/\+9190000\d{5}/);
    expect((await g.call("POST", `/cases/${c.caseId}/reveal`, { reason: "quality_review" })).status).toBe(403);
    expect((await g.call("POST", `/cases/${c.caseId}/chat`)).status).toBe(403);
    expect((await g.call("POST", `/conversations/${c.id}/link`)).status).toBe(403);
    const audited = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE actor_id = ?").bind(g.id).first<{ n: number }>();
    expect(audited!.n).toBe(0);
  });

  it("works a case on the simulated TMS without a network request", async () => {
    const c = await demoCase();
    const g = await guest();
    expect((await g.call("POST", `/conversations/${c.id}/takeover`)).status).toBe(200);
    expect((await g.call("POST", `/conversations/${c.id}/messages`, { requestId: crypto.randomUUID(), text: "We will come tomorrow." })).status).toBe(200);
    expect((await g.call("POST", `/cases/${c.caseId}/actions`, book())).body).toMatchObject({ outcome: "verified" });
    expect((await g.call("POST", `/conversations/${c.id}/release`)).status).toBe(200);
    expect(await conv(c.id)).toEqual({ state: "verified_closed", holder: null });
  });

  it("a real TMS key can be neither stored nor used for the demo tenant, nor the demo key elsewhere", async () => {
    await demoCase();
    const store = credentialStore(e);
    const now = Date.now();
    await expect(store.put(DEMO_TENANT_ID, "real_looking_key", now, { activate: true })).rejects.toBeInstanceOf(CredentialTenantConflictError);
    const r = await consoleRig();
    await expect(store.put(r.tenant, DEMO_TMS_KEY, now)).rejects.toBeInstanceOf(CredentialTenantConflictError);
    expect(await store.getKey(DEMO_TENANT_ID)).toBe(DEMO_TMS_KEY);
    // A row written past the store (by hand) is not used either.
    const fp = await tmsKeyFingerprint(e.IDENTITY_HMAC_KEY!, "real_looking_key");
    const ct = await encryptField(e.CREDENTIAL_ENCRYPTION_KEY!, "real_looking_key", `tms_credential:v1:${DEMO_TENANT_ID}:${fp}:k1`);
    await env.DB.prepare("INSERT INTO tms_credentials (id, tenant_id, key_fingerprint, key_ciphertext, key_version, created_at, activated_at) VALUES ('cred_planted', ?, ?, ?, 1, ?, ?)").bind(DEMO_TENANT_ID, fp, ct, now + 1e9, now + 1e9).run();
    expect(await store.getKey(DEMO_TENANT_ID)).toBeNull();
    expect(await store.getKeyById(DEMO_TENANT_ID, "cred_planted")).toBeNull();
    const c = await demoCase();
    await env.DB.prepare("UPDATE conversations SET credential_id = 'cred_planted' WHERE id = ?").bind(c.id).run();
    const g = await guest();
    await g.call("POST", `/conversations/${c.id}/takeover`);
    expect((await g.call("POST", `/cases/${c.caseId}/actions`, book())).body.error.code).toBe("CREDENTIAL_UNAVAILABLE");
    await env.DB.prepare("UPDATE conversations SET credential_id = NULL WHERE id = ?").bind(c.id).run();
    await env.DB.prepare("DELETE FROM tms_credentials WHERE id = 'cred_planted'").run();
  });
});

describe("guest rate limits", () => {
  const perNetwork = GUEST_LIMITS.sessionsPerNetwork[0]!;
  const perMinute = GUEST_LIMITS.changesPerGuest[0]!;

  it("refuses a network's sessions beyond the limit with an accurate Retry-After", async () => {
    const ip = newIp();
    const got = await Promise.all(Array.from({ length: perNetwork.limit + 5 }, () => enter({ ip })));
    expect(got.filter((x) => x.status === 200)).toHaveLength(perNetwork.limit);
    const refused = got.filter((x) => x.status === 429);
    expect(refused).toHaveLength(5);
    expect(refused[0]!.headers.get("set-cookie")).toBeNull();
    const wait = Number(refused[0]!.headers.get("retry-after"));
    expect(wait).toBeGreaterThan(3_500);
    expect(wait).toBeLessThanOrEqual(3_600);
    expect(await refused[0]!.json()).toEqual({ error: { code: "GUEST_SESSION_LIMIT", message: expect.stringMatching(/new demo sessions.*60 minutes/) } });
    expect((await enter()).status).toBe(200); // another network
    time.offset = (wait - 60) * 1_000;
    expect((await enter({ ip })).status).toBe(429);
    time.offset = (wait + 1) * 1_000;
    expect((await enter({ ip })).status).toBe(200);
  });

  it("counts an IPv6 /64 as one network", async () => {
    for (let i = 0; i < perNetwork.limit; i += 20) await Promise.all(Array.from({ length: 20 }, (_, k) => enter({ ip: `2001:db8:5:6::${(i + k + 1).toString(16)}` })));
    expect((await enter({ ip: "2001:0db8:0005:0006:ffff:1:2:3" })).status).toBe(429);
    expect((await enter({ ip: "2001:db8:5:7::1" })).status).toBe(200);
  });

  it("an overall refusal gives the network its place back, and a network refusal takes no overall place", async () => {
    const before = clock.now();
    for (const rule of GUEST_LIMITS.sessionsOverall) {
      await fill("sessions:all", rule, before);
      const ids = new Set<string>();
      const spy = { ...e, GUEST_LIMITER: { idFromName: (n: string) => (ids.add(n), e.GUEST_LIMITER!.idFromName(n)), get: (id: DurableObjectId) => e.GUEST_LIMITER!.get(id) } } as unknown as typeof e;
      const res = await enter({ e: spy });
      expect(res.status).toBe(429);
      expect(Math.abs(Number(res.headers.get("retry-after")) - rule.windowMs / 1_000)).toBeLessThan(30);
      const mine = [...ids].find((n) => n !== "sessions:all")!;
      expect(await used(mine)).toBe(0);
      await clear("sessions:all");
      await fill(mine, perNetwork);
    }
    expect(await used("sessions:all")).toBe(0);
  });

  it("a network at its limit costs nothing overall", async () => {
    const ip = newIp();
    await Promise.all(Array.from({ length: perNetwork.limit }, () => enter({ ip })));
    const all = await used("sessions:all");
    for (let i = 0; i < 5; i++) expect((await enter({ ip })).status).toBe(429);
    expect(await used("sessions:all")).toBe(all);
  });

  it("gives both places back when the guest cannot be created", async () => {
    const all = await used("sessions:all");
    const DB = { prepare: (q: string) => e.DB.prepare(q), batch: () => Promise.reject(new Error("D1 down")) } as unknown as D1Database;
    const res = await enter({ e: { ...e, DB } });
    expect(res.status).toBe(500);
    expect(((await res.json()) as any).error.code).toBe("INTERNAL");
    expect(await used("sessions:all")).toBe(all);
  });

  it("limits one guest's changes per minute and per session, not their reading, sign-out or other guests", async () => {
    const [a, b] = [await guest(), await guest()];
    const c = await demoCase();
    for (let i = 0; i < perMinute.limit; i++) expect((await a.call("POST", `/conversations/${c.id}/${i % 2 ? "release" : "takeover"}`)).status, `change ${i + 1}`).toBe(200);
    const no = await a.call("POST", `/conversations/${c.id}/takeover`);
    expect(no.status).toBe(429);
    expect(no.body.error).toEqual({ code: "GUEST_CHANGE_LIMIT", message: expect.stringMatching(/limit for changes.*Nothing was changed.*seconds?\. You can keep reading/) });
    expect(Number(no.retryAfter)).toBeGreaterThan(0);
    expect(Number(no.retryAfter)).toBeLessThanOrEqual(60);
    expect(JSON.stringify(no.body)).not.toContain(a.id);
    expect((await conv(c.id))!.holder).toBeNull();
    expect((await a.call("GET", "/cases")).status).toBe(200);
    expect((await b.call("POST", `/conversations/${c.id}/takeover`)).status).toBe(200);
    expect((await b.call("POST", `/conversations/${c.id}/release`)).status).toBe(200);
    time.offset = (Number(no.retryAfter) + 1) * 1_000;
    expect((await a.call("POST", `/conversations/${c.id}/takeover`)).status).toBe(200);
    await fill(`changes:${a.id}`, GUEST_LIMITS.changesPerGuest[1]!, clock.now() - 10 * 60_000);
    const spent = await a.call("POST", `/conversations/${c.id}/release`);
    expect(spent.status).toBe(429);
    expect(Math.abs(Number(spent.retryAfter) - 110 * 60)).toBeLessThan(30);
    expect((await a.call("POST", "/logout")).status).toBe(200);
  });

  it("charges only a change that is about to be written", async () => {
    const [a, b] = [await guest(), await guest()];
    const [mine, theirs] = [await demoCase(), await demoCase()];
    const places = () => used(`changes:${a.id}`);
    await b.call("POST", `/conversations/${theirs.id}/takeover`);
    const r = await consoleRig();
    const other = await r.opened();
    const id = () => crypto.randomUUID();
    for (const [path, body, status] of [
      [`/cases/${mine.caseId}/reveal`, { reason: "quality_review" }, 403],
      [`/cases/${mine.caseId}/chat`, {}, 403],
      [`/conversations/${mine.id}/link`, {}, 403],
      [`/cases/${mine.caseId}/actions`, { requestId: "x" }, 400],
      [`/cases/${mine.caseId}/actions`, { requestId: id(), action: { type: "rto", reason: "not_wanted" } }, 400],
      [`/cases/${mine.caseId}/actions`, book(), 409], // not taken over
      [`/cases/${theirs.caseId}/actions`, book(), 409],
      [`/cases/${other.caseId}/actions`, book(), 404],
      [`/conversations/${mine.id}/messages`, { requestId: id(), text: "" }, 400],
      [`/conversations/${mine.id}/messages`, { requestId: id(), text: "hello" }, 409],
      [`/conversations/${mine.id}/release`, {}, 409],
      [`/conversations/${theirs.id}/takeover`, {}, 409],
      [`/conversations/${other.id}/takeover`, {}, 404],
      ["/nope", {}, 404],
    ] as const) expect((await a.call("POST", path, body)).status, path).toBe(status);
    for (const p of ["/me", "/cases", "/brands", "/metrics", `/cases/${mine.caseId}`]) await a.call("GET", p);
    expect((await caller("dr_ops=forged.token")("POST", `/conversations/${mine.id}/takeover`)).status).toBe(401);
    expect(await places()).toBe(0);

    expect((await a.call("POST", `/conversations/${mine.id}/takeover`)).status).toBe(200);
    expect((await a.call("POST", `/conversations/${mine.id}/takeover`)).status).toBe(200); // already theirs
    expect(await places()).toBe(1);
    expect((await a.call("POST", `/conversations/${mine.id}/messages`, { requestId: id(), text: "You will get a full refund" })).status).toBe(422);
    expect((await a.call("POST", `/cases/${mine.caseId}/actions`, { requestId: id(), action: { type: "address_update", line1: "1 Test Road", landmark: "Park", city: "Pune", pincode: "012345" } })).status).toBe(422);
    expect(await places()).toBe(1);
    const same = { requestId: id(), text: "We will come tomorrow." };
    const twins = await Promise.all([a.call("POST", `/conversations/${mine.id}/messages`, same), a.call("POST", `/conversations/${mine.id}/messages`, same)]);
    expect(twins.map((t) => t.status)).toEqual([200, 200]);
    expect((await a.call("POST", `/conversations/${mine.id}/messages`, same)).status).toBe(200); // replayed
    expect(await places()).toBe(2);
  });

  it("a limiter that fails refuses changes and new guests with its own code; permissions still decide first", async () => {
    const [a, c] = [await guest(), await demoCase()];
    const other = await (await consoleRig()).opened();
    await overwrite(`changes:${a.id}`, { keepMs: 1, places: 5 }); // a real storage fault: the object throws
    const no = await a.call("POST", `/conversations/${c.id}/takeover`);
    expect(no).toMatchObject({ status: 503, retryAfter: "5", body: { error: { code: "GUEST_LIMITER_UNAVAILABLE", message: expect.stringContaining("nothing was changed") } } });
    expect((await conv(c.id))!.holder).toBeNull();
    expect((await a.call("POST", `/cases/${c.caseId}/reveal`, { reason: "quality_review" })).status).toBe(403);
    expect((await a.call("POST", `/conversations/${other.id}/takeover`)).status).toBe(404);
    expect((await a.call("GET", `/cases/${other.caseId}`)).status).toBe(404);
    expect((await a.call("GET", "/cases")).status).toBe(200);
    await overwrite("sessions:all", { keepMs: 1, places: 5 });
    const res = await enter();
    expect(res.status).toBe(503);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(((await res.json()) as any).error.code).toBe("GUEST_LIMITER_UNAVAILABLE");
    await clear("sessions:all");
    expect((await a.call("POST", "/logout")).status).toBe(200);
  });

  it("a lost answer is repeated without counting twice", async () => {
    const [a, c] = [await guest(), await demoCase()];
    let dropped = 0;
    const ns = e.GUEST_LIMITER!;
    const flaky = {
      idFromName: (n: string) => ns.idFromName(n),
      get: (id: DurableObjectId) => ({
        take: async (...x: [string, any, number]) => {
          const answer = await ns.get(id).take(...x);
          if (dropped++ === 0) throw new Error("connection lost");
          return answer;
        },
      }),
    };
    expect((await a.call("POST", `/conversations/${c.id}/takeover`, {}, { ...e, GUEST_LIMITER: flaky } as unknown as typeof e)).status).toBe(200);
    expect(dropped).toBe(2);
    expect(await used(`changes:${a.id}`)).toBe(1);
  });
});

describe("guest records", () => {
  it("deletes expired guests who changed nothing, and keeps everyone else", async () => {
    const idle = await Promise.all(Array.from({ length: 60 }, () => guest()));
    const [worked, holding, c, d] = [await guest(), await guest(), await demoCase(), await demoCase()];
    await worked.call("POST", `/conversations/${c.id}/takeover`);
    await worked.call("POST", `/conversations/${c.id}/release`);
    await holding.call("POST", `/conversations/${d.id}/takeover`);
    const exists = async (id: string) => !!(await env.DB.prepare("SELECT 1 FROM users u JOIN operator_credentials c ON c.user_id = u.id WHERE u.id = ?").bind(id).first());
    expect(await purgeUnusedGuests(e, clock.now() + GUEST_TTL_MS)).toBe(0); // expired only now: not yet
    time.offset = 3.5 * 60 * 60_000;
    const fresh = await guest();
    while ((await purgeUnusedGuests(e, clock.now())) > 0);
    for (const g of idle) expect(await exists(g.id)).toBe(false);
    for (const g of [worked, holding, fresh]) expect(await exists(g.id)).toBe(true);
    const real = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE substr(id, 1, 4) <> 'gst_'").first<{ n: number }>();
    expect(real!.n).toBeGreaterThan(0);
    expect((await fresh.call("GET", "/me")).status).toBe(200);
    expect((await idle[0]!.call("GET", "/me")).status).toBe(401);
  });
});

describe("guest takeovers", () => {
  it("a live guest's takeover is respected; an expired one can be taken over", async () => {
    const c = await demoCase();
    const [a, b] = [await guest(), await guest()];
    expect((await a.call("POST", `/conversations/${c.id}/takeover`)).status).toBe(200);
    expect((await b.call("POST", `/conversations/${c.id}/takeover`)).body.error.code).toBe("HELD_BY_ANOTHER_OPERATOR");
    time.offset = GUEST_TTL_MS + 5_000;
    const late = await guest();
    // `late` was created at the shifted time; `a` and `b` have expired.
    expect((await late.call("POST", `/conversations/${c.id}/takeover`)).status).toBe(200);
    expect(await conv(c.id)).toEqual({ state: "human_takeover", holder: late.id });
    expect((await late.call("POST", `/conversations/${c.id}/messages`, { requestId: crypto.randomUUID(), text: "Hello, how can we help?" })).status).toBe(200);
  });

  it("two guests reclaiming at once: exactly one gets the conversation", async () => {
    const c = await demoCase();
    const a = await guest();
    await a.call("POST", `/conversations/${c.id}/takeover`);
    await a.call("POST", "/logout");
    const [x, y] = [await guest(), await guest()];
    const res = await Promise.all([x.call("POST", `/conversations/${c.id}/takeover`), y.call("POST", `/conversations/${c.id}/takeover`)]);
    expect(res.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await conv(c.id))!.holder).toBe(res[0]!.status === 200 ? x.id : y.id);
  });

  it("concurrent bookings by the holder and another guest write once", async () => {
    const c = await demoCase();
    const [a, b] = [await guest(), await guest()];
    await a.call("POST", `/conversations/${c.id}/takeover`);
    const same = book();
    const res = await Promise.all([a.call("POST", `/cases/${c.caseId}/actions`, same), a.call("POST", `/cases/${c.caseId}/actions`, same), b.call("POST", `/cases/${c.caseId}/actions`, book())]);
    expect(res[2]!.body.error.code).toBe("HELD_BY_ANOTHER_OPERATOR");
    const rows = (await env.DB.prepare("SELECT status FROM shipment_actions WHERE awb = ?").bind(c.awb).all()).results;
    expect(rows).toEqual([{ status: "verified" }]);
  });

  it("the cron returns abandoned conversations to the agent, and only those", async () => {
    const [left, held] = [await demoCase(), await demoCase()];
    const [a, b] = [await guest(), await guest()];
    await a.call("POST", `/conversations/${left.id}/takeover`);
    await b.call("POST", `/conversations/${held.id}/takeover`);
    // A real operator's takeover, however old, is never released by the sweep.
    const real = await consoleRig();
    const theirs = await real.opened();
    await real.operator.call("POST", `/conversations/${theirs.id}/takeover`, {});
    await a.call("POST", "/logout");
    while ((await sweepGuestTakeovers(e, { clock })) > 0);
    expect(await conv(left.id)).toEqual({ state: "awaiting_reply", holder: null });
    expect((await conv(held.id))!.holder).toBe(b.id);
    // Switching the demo off ends the rest.
    while ((await sweepGuestTakeovers(off, { clock })) > 0);
    expect(await conv(held.id)).toEqual({ state: "awaiting_reply", holder: null });
    expect(await conv(theirs.id)).toEqual({ state: "human_takeover", holder: real.operator.userId });
  });

  it("the scheduled run does it on a run that does not poll", async () => {
    const c = await demoCase();
    const a = await guest();
    await a.call("POST", `/conversations/${c.id}/takeover`);
    await a.call("POST", "/logout");
    // Reminders of the other tests' synthetic tenants would fire here and call their own fake TMS.
    await env.DB.prepare("UPDATE reminder_jobs SET status = 'cancelled' WHERE tenant_id <> ? AND status = 'scheduled'").bind(DEMO_TENANT_ID).run();
    const run = 5 * 60_000;
    const at = Math.floor(Date.now() / (3 * run)) * 3 * run;
    for (let i = 0; i < 6 && (await conv(c.id))!.holder; i++) await runScheduled(e, { now: () => at + (i % 2) * run }, {});
    expect(await conv(c.id)).toEqual({ state: "awaiting_reply", holder: null });
  });
});
