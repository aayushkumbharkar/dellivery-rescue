/** M5.6 + M6.6: authentication, session expiry / tampering / revocation, tenant isolation. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { post, rig, WED_10_IST } from "./support/eval-rig";
import { consoleRig } from "./support/console-rig";

const HOUR = 3_600_000;
const PATHS: [string, string][] = [
  ["GET", "/me"], ["GET", "/brands"], ["GET", "/cases"], ["GET", "/cases/case_x"], ["GET", "/metrics"], ["GET", "/nope"],
  ["POST", "/cases/case_x/reveal"], ["POST", "/cases/case_x/actions"], ["POST", "/conversations/cv_x/takeover"], ["POST", "/conversations/cv_x/release"], ["POST", "/conversations/cv_x/messages"],
];

describe("console authentication", () => {
  it("every console path answers 401 without a session", async () => {
    const r = rig();
    for (const [method, path] of PATHS) {
      const res = await r.app.request(`/api/console${path}`, { method, headers: { "content-type": "application/json" }, ...(method === "POST" ? { body: "{}" } : {}) }, r.e);
      expect(res.status, path).toBe(401);
      expect(await res.json()).toEqual({ error: { code: "UNAUTHENTICATED", message: expect.any(String) } });
    }
  });

  it("login sets an HttpOnly, Secure, SameSite=Strict cookie and stores only a hash of the key", async () => {
    const r = await consoleRig();
    expect(r.operator.status).toBe(200);
    expect(r.operator.setCookie).toMatch(/HttpOnly/);
    expect(r.operator.setCookie).toMatch(/Secure/);
    expect(r.operator.setCookie).toMatch(/SameSite=Strict/);
    expect(r.operator.setCookie).toMatch(/Path=\/api\/console/);
    const row = await env.DB.prepare("SELECT access_key_hash FROM operator_credentials WHERE user_id = ?").bind(r.operator.userId).first<{ access_key_hash: string }>();
    expect(row!.access_key_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(r.operator.accessKey);
    const me = await r.operator.call("GET", "/me");
    expect(me.body).toEqual({ operator: { id: r.operator.userId, displayName: "Synthetic Operator", role: "ops_agent" } });
  });

  it("rejects a wrong key, a tampered cookie, an expired session, a disabled user and a logged-out session", async () => {
    const r = await consoleRig();
    expect((await r.app.request("/api/console/login", post({ accessKey: `drk_${"A".repeat(43)}` }), r.e)).status).toBe(401);
    const get = async (cookie: string) => (await r.app.request("/api/console/me", { headers: { cookie } }, r.e)).status;
    expect(await get(r.operator.cookie)).toBe(200);
    const flipped = r.operator.cookie.slice(0, -1) + (r.operator.cookie.endsWith("0") ? "1" : "0");
    expect(await get(flipped)).toBe(401);
    r.clock.set(WED_10_IST + 9 * HOUR);
    expect(await get(r.operator.cookie)).toBe(401);
    r.clock.set(WED_10_IST);
    await env.DB.prepare("UPDATE users SET disabled_at = ? WHERE id = ?").bind(WED_10_IST, r.operator.userId).run();
    expect(await get(r.operator.cookie)).toBe(401);
    const second = await r.login("ops_lead");
    expect((await second.call("POST", "/logout", {})).status).toBe(200);
    expect(await get(second.cookie)).toBe(401); // revoked server-side, not just cleared in the browser
  });

  it("refuses a cross-site state-changing request and a non-JSON one", async () => {
    const r = await consoleRig();
    const send = async (headers: Record<string, string>) => (await r.app.request("/api/console/logout", { method: "POST", headers: { cookie: r.operator.cookie, ...headers }, body: "{}" }, r.e)).status;
    expect(await send({ "content-type": "application/json", "sec-fetch-site": "cross-site" })).toBe(403);
    expect(await send({ "content-type": "text/plain" })).toBe(415);
  });

  it("answers 503 (never open access) when the session secret is missing or malformed", async () => {
    const r = await consoleRig();
    for (const OPERATOR_SESSION_SECRET of [undefined, "short"]) {
      const res = await r.app.request("/api/console/me", { headers: { cookie: r.operator.cookie } }, { ...r.e, OPERATOR_SESSION_SECRET });
      expect(res.status).toBe(503);
    }
  });

  it("another tenant's operator sees nothing and can change nothing", async () => {
    const a = await consoleRig();
    const b = await consoleRig();
    const c = await a.opened();
    expect((await a.operator.call("GET", "/cases")).body.total).toBe(1);
    expect((await b.operator.call("GET", "/cases")).body).toMatchObject({ total: 0, cases: [] });
    expect((await b.operator.call("GET", `/cases/${c.caseId}`)).status).toBe(404);
    const lead = await b.login("ops_lead");
    expect((await lead.call("POST", `/cases/${c.caseId}/reveal`, { reason: "quality_review" })).status).toBe(404);
    expect((await lead.call("POST", `/conversations/${c.id}/takeover`, {})).status).toBe(404);
    expect((await lead.call("POST", `/conversations/${c.id}/release`, {})).status).toBe(404);
    expect((await lead.call("POST", `/conversations/${c.id}/messages`, { requestId: crypto.randomUUID(), text: "hello" })).status).toBe(404);
    expect((await lead.call("POST", `/cases/${c.caseId}/actions`, { requestId: crypto.randomUUID(), action: { type: "opt_out" } })).status).toBe(404);
    expect((await b.operator.call("GET", "/metrics")).body.metrics.cases).toBe(0);
    expect((await a.conv(c.id))!.state).toBe("awaiting_reply");
  });
});
