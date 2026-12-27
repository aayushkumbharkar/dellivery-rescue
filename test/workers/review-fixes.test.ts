/** Fixes from the Stage 5/6 integration review. Synthetic data, fake TMS only. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { decryptField, hmacSha256Hex } from "../../src/domain/privacy/crypto";
import { operatorAction } from "../../src/worker/console/operator-actions";
import { operatorSend } from "../../src/worker/console/operator-send";
import { inlineSql, operatorRecords } from "../../src/worker/console/provisioning";
import { actorFor, releaseConversation } from "../../src/worker/conversations/service";
import type { AppEnv } from "../../src/worker/env";
import { post, WED_10_IST } from "./support/eval-rig";
import { consoleRig } from "./support/console-rig";

type Rig = Awaited<ReturnType<typeof consoleRig>>;
const take = (r: Rig, id: string) => r.operator.call("POST", `/conversations/${id}/takeover`, {});
const act = (r: Rig, caseId: string, action: unknown, requestId: string = crypto.randomUUID()) => r.operator.call("POST", `/cases/${caseId}/actions`, { requestId, action });
const reattempt = { type: "reattempt", date: "2026-12-24", slot: "evening" };
const address = { type: "address_update", line1: "14 Synthetic Road", landmark: "Test Tower", city: "Testpur", pincode: "560001" };
const count = async (sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).first<{ n: number }>())!.n;
async function held(r: Rig) {
  const c = await r.opened();
  await take(r, c.id);
  return c;
}

describe("customer chat link from the console", () => {
  const issue = (r: Rig, id: string, op = r.operator) => op.call("POST", `/conversations/${id}/link`, {});

  it("issues a fragment link that works on the chat API, and audits it without the token", async () => {
    const r = await consoleRig({ role: "ops_lead" });
    const c = await r.opened();
    const res = await issue(r, c.id);
    expect(res.status).toBe(200);
    expect(res.body.path).toMatch(/^\/c#[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(res.body.expiresAt).toBe(WED_10_IST + 72 * 60 * 60_000);
    const token = res.body.path.slice(3) as string;
    const chat = await r.app.request("/api/chat/conversation", { headers: { authorization: `Bearer ${token}` } }, r.e);
    expect(chat.status).toBe(200);
    const audit = await env.DB.prepare("SELECT actor_id, target_id, detail_json FROM audit_events WHERE tenant_id = ? AND action = 'console.chat_link_issued'").bind(r.tenant).all<Record<string, string>>();
    expect(audit.results).toEqual([{ actor_id: r.operator.userId, target_id: c.id, detail_json: expect.any(String) }]);
    expect(audit.results[0]!.detail_json).not.toContain(token.slice(0, 20));
    expect(r.logs.join("\n")).not.toContain(token.slice(0, 20));
  });

  it("the token is accepted in the Authorization header only, never a path or query", async () => {
    const r = await consoleRig({ role: "ops_lead" });
    const c = await r.opened();
    const token = (await issue(r, c.id)).body.path.slice(3) as string;
    for (const path of [`/api/chat/conversation?token=${token}`, `/api/chat/${token}/conversation`, `/api/chat/conversation/${token}`]) {
      expect((await r.app.request(path, {}, r.e)).status, path.slice(0, 30)).toBe(401);
    }
  });

  it("another tenant gets 404, no session 401, and an ops_agent 403 (a link shows the unmasked chat)", async () => {
    const r = await consoleRig({ role: "ops_lead" });
    const c = await r.opened();
    const other = await consoleRig({ role: "ops_lead" });
    expect((await issue(other, c.id)).status).toBe(404);
    const anon = await r.app.request(`/api/console/conversations/${c.id}/link`, post({}), r.e);
    expect(anon.status).toBe(401);
    expect((await issue(r, c.id, await r.login("ops_agent"))).status).toBe(403);
    expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'console.chat_link_issued' AND target_id = ?", c.id)).toBe(0);
  });

  it("answers 503 and audits nothing without a usable link secret", async () => {
    const r = await consoleRig({ role: "ops_lead" });
    const c = await r.opened();
    r.e.CHAT_LINK_SECRET = "c2hvcnQ=";
    const res = await issue(r, c.id);
    expect([res.status, res.body.error.code]).toEqual([503, "CONFIG_INVALID"]);
    expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE action = 'console.chat_link_issued' AND target_id = ?", c.id)).toBe(0);
  });
});

describe("operator provisioning records", () => {
  it("the SQL the script runs creates an operator the Worker lets sign in", async () => {
    const r = await consoleRig();
    const made = await operatorRecords(hmacSha256Hex, r.e.IDENTITY_HMAC_KEY!, { tenantId: r.tenant, email: "Lead@Ops.Test", displayName: "O'Synthetic", role: "ops_lead", now: WED_10_IST });
    await env.DB.batch(made.statements.map((s) => env.DB.prepare(inlineSql(s))));
    const res = await r.app.request("/api/console/login", post({ accessKey: made.accessKey }), r.e);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { operator: unknown }).operator).toEqual({ id: made.userId, displayName: "O'Synthetic", role: "ops_lead" });
    expect(made.statements.map(inlineSql).join(";")).not.toContain(made.accessKey);
  });
});

describe("a failed actor release does not silence the agent", () => {
  const flaky = (e: AppEnv, calls: { n: number }): AppEnv => ({
    ...e,
    CONVERSATION_ACTOR: {
      idFromName: (n: string) => e.CONVERSATION_ACTOR.idFromName(n),
      get: (id: DurableObjectId) => {
        const stub = e.CONVERSATION_ACTOR.get(id) as unknown as Record<string, (...a: unknown[]) => unknown>;
        return new Proxy({}, { get: (_t, p: string) => (p === "release" ? async () => { calls.n++; throw new Error("synthetic"); } : (...a: unknown[]) => stub[p]!(...a)) });
      },
    } as unknown as AppEnv["CONVERSATION_ACTOR"],
  });

  it("release retries once and succeeds (D1 committed); the next turn frees the actor and answers", async () => {
    const r = await consoleRig();
    const c = await held(r);
    const calls = { n: 0 };
    expect(await releaseConversation(flaky(r.e, calls), r.deps, r.tenant, c.id, r.operator.userId)).toBe(true);
    expect(calls.n).toBe(2);
    expect((await actorFor(r.e, c.id).lockState()).takeover).not.toBeNull();
    expect((await r.say(c.id, "tomorrow evening please")).body.messages).toHaveLength(1);
    expect((await actorFor(r.e, c.id).lockState()).takeover).toBeNull();
  });
});

describe("operator opt-out must be recordable", () => {
  it("contact scope without a contact identity: kept for the shipment (owner decision), not refused", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    await env.DB.batch([
      env.DB.prepare("UPDATE conversations SET contact_hmac = NULL WHERE tenant_id = ?").bind(r.tenant),
      env.DB.prepare("DELETE FROM customer_identifiers WHERE tenant_id = ?").bind(r.tenant),
    ]);
    r.e.EVAL_API_ENABLED = "false"; // contact scope
    const res = await act(r, c.caseId, { type: "opt_out" });
    expect([res.status, res.body.outcome]).toEqual([200, "verified"]);
    expect(r.api.writes(c.n.awb).map((w) => w.actionType)).toEqual(["opt_out"]);
    expect((await r.conv(c.id))!.state).toBe("opted_out");
    expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE tenant_id = ? AND action LIKE 'console.action%'", r.tenant)).toBe(2);
    expect(await count("SELECT COUNT(*) AS n FROM customer_opt_outs WHERE tenant_id = ? AND scope = 'shipment' AND contact_hmac IS NULL AND shipment_id = ?", r.tenant, c.shipmentId)).toBe(1);
  });
});

describe("a missing data key stops operator writes before they start", () => {
  it("operatorAction and operatorSend answer CONFIG_INVALID and write nothing", async () => {
    const r = await consoleRig();
    const c = await held(r);
    const op = { id: r.operator.userId, tenantId: r.tenant, role: "ops_agent" as const, displayName: "x", tenantKind: "evaluator" as const };
    for (const key of [undefined, "", "c2hvcnQ="]) {
      const bad = { ...r.e, DATA_ENCRYPTION_KEY: key } as AppEnv;
      expect(await operatorAction(bad, r.deps, op, c.caseId, { type: "payment_mode" }, crypto.randomUUID())).toEqual({ ok: false, status: 503, code: "CONFIG_INVALID" });
      expect(await operatorSend(bad, r.deps, r.tenant, c.id, op.id, "hello", crypto.randomUUID())).toEqual({ ok: false, code: "CONFIG_INVALID" });
    }
    expect(r.api.writes(c.n.awb)).toHaveLength(0);
    expect(await count("SELECT COUNT(*) AS n FROM audit_events WHERE tenant_id = ? AND action != 'console.chat_link_issued'", r.tenant)).toBe(0);
  });
});

describe("a repeated request id returns the stored outcome", () => {
  it("action: same id and body replays; a different body or operator is refused; one write", async () => {
    const r = await consoleRig();
    const c = await held(r);
    const requestId = crypto.randomUUID();
    const first = await act(r, c.caseId, reattempt, requestId);
    expect(first.body.outcome).toBe("verified");
    await r.operator.call("POST", `/conversations/${c.id}/release`, {});
    const again = await act(r, c.caseId, reattempt, requestId);
    expect([again.status, again.body]).toEqual([200, first.body]);
    expect((await act(r, c.caseId, { ...reattempt, slot: "morning" }, requestId)).body.error.code).toBe("DUPLICATE_REQUEST");
    const other = await r.login("ops_agent");
    expect((await other.call("POST", `/cases/${c.caseId}/actions`, { requestId, action: reattempt })).body.error.code).toBe("DUPLICATE_REQUEST");
    expect(r.api.writes(c.n.awb)).toHaveLength(1);
  });

  it("message: the same id and text returns the stored message id, even after release", async () => {
    const r = await consoleRig();
    const c = await held(r);
    const requestId = crypto.randomUUID();
    const send = (text: string) => r.operator.call("POST", `/conversations/${c.id}/messages`, { requestId, text });
    const first = await send("We will call you.");
    await r.operator.call("POST", `/conversations/${c.id}/release`, {});
    const again = await send("We will call you.");
    expect([again.status, again.body]).toEqual([200, first.body]);
    expect((await send("Something else")).body.error.code).toBe("DUPLICATE_REQUEST");
    expect((await r.messages(c.id)).filter((m) => m.sender === "operator")).toHaveLength(1);
  });
});

describe("verified operator address update", () => {
  it("updates the local encrypted address", async () => {
    const r = await consoleRig();
    const c = await held(r);
    expect((await act(r, c.caseId, address)).body.outcome).toBe("verified");
    const row = (await env.DB.prepare("SELECT address_ct FROM shipments WHERE tenant_id = ? AND id = ?").bind(r.tenant, c.shipmentId).first<{ address_ct: string }>())!;
    const { type: _t, ...fields } = address;
    expect(JSON.parse(await decryptField(r.e.DATA_ENCRYPTION_KEY!, row.address_ct, `shipment.address:${r.tenant}:${c.shipmentId}`))).toEqual(fields);
  });
});

describe("release decides inside the update", () => {
  it("a booking verified while releasing is not handed back to the agent", async () => {
    const r = await consoleRig();
    const c = await held(r);
    const deps = { ...r.deps, beforeCommit: async () => void (await act(r, c.caseId, reattempt)) };
    expect(await releaseConversation(r.e, deps, r.tenant, c.id, r.operator.userId)).toBe(true);
    expect((await r.conv(c.id))!.state).toBe("verified_closed");
  });

  it("an RTO confirmed while releasing ends ineligible", async () => {
    const r = await consoleRig();
    const c = await held(r);
    const deps = { ...r.deps, beforeCommit: async () => void (await env.DB.prepare("UPDATE shipments SET status = 'RTO_CONFIRMED' WHERE tenant_id = ? AND id = ?").bind(r.tenant, c.shipmentId).run()) };
    expect(await releaseConversation(r.e, deps, r.tenant, c.id, r.operator.userId)).toBe(true);
    expect(await r.conv(c.id)).toMatchObject({ state: "ineligible", eligibility_code: "SHIPMENT_RTO" });
  });
});
