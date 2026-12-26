/** M5.4: operator writes go through the policy checks, ActionExecutor and the ledger (fake TMS only). */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { consoleRig } from "./support/console-rig";

type Rig = Awaited<ReturnType<typeof consoleRig>>;
const act = (r: Rig, caseId: string, action: unknown, requestId: string = crypto.randomUUID()) => r.operator.call("POST", `/cases/${caseId}/actions`, { requestId, action });
const reattempt = { type: "reattempt", date: "2026-12-24", slot: "evening" };
const address = { type: "address_update", line1: "14 Synthetic Road", landmark: "Test Tower", city: "Testpur", pincode: "560001" };
const ledger = async (r: Rig, shipmentId: string) =>
  (await env.DB.prepare("SELECT action_type, status, created_by FROM shipment_actions WHERE tenant_id = ? AND shipment_id = ?").bind(r.tenant, shipmentId).all()).results;

async function held(r: Rig) {
  const c = await r.opened();
  await r.operator.call("POST", `/conversations/${c.id}/takeover`, {});
  return c;
}

describe("operator actions", () => {
  it("requires takeover while the agent is handling the conversation", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const res = await act(r, c.caseId, reattempt);
    expect([res.status, res.body.error.code]).toEqual([409, "TAKEOVER_REQUIRED"]);
    expect(r.api.writes(c.n.awb)).toHaveLength(0);
  });

  it("books a reattempt once: ledger, verification, operator on the timeline, release does not reopen", async () => {
    const r = await consoleRig();
    const c = await held(r);
    const requestId = crypto.randomUUID();
    const res = await act(r, c.caseId, reattempt, requestId);
    expect(res.body).toMatchObject({ outcome: "verified", actionType: "reattempt" });
    expect((await act(r, c.caseId, reattempt, requestId)).body.error.code).toBe("DUPLICATE_REQUEST");
    expect((await act(r, c.caseId, reattempt)).body.outcome).toBe("blocked");
    expect(r.api.writes(c.n.awb)).toHaveLength(1);
    expect((await ledger(r, c.shipmentId))[0]).toEqual({ action_type: "reattempt", status: "verified", created_by: "operator" });
    const ev = await env.DB.prepare("SELECT actor FROM shipment_timeline WHERE tenant_id = ? AND case_id = ? AND event_type = 'action_verified'").bind(r.tenant, c.caseId).first();
    expect(ev).toEqual({ actor: "operator" });
    await r.operator.call("POST", `/conversations/${c.id}/release`, {});
    expect((await r.conv(c.id))!.state).toBe("verified_closed");
  });

  it("applies the same policy: no Sunday, no unserviceable PIN, no disabled or post-RTO write", async () => {
    const r = await consoleRig();
    r.clock.set(Date.parse("2026-12-24T10:00:00+05:30")); // Sunday the 27th is now inside today..today+3
    r.operator = await r.login("ops_agent");
    const c = await held(r);
    expect((await act(r, c.caseId, { ...reattempt, date: "2026-12-27" })).body).toMatchObject({ outcome: "blocked", code: "SUNDAY" });
    await env.DB.prepare("INSERT INTO brand_configs (id, tenant_id, brand_id, version, config_json, is_active, created_at) SELECT ?, tenant_id, brand_id, 1, ?, 1, 0 FROM shipments WHERE id = ?")
      .bind(`cfg_${c.shipmentId}`, JSON.stringify({ enabledActions: { payment_mode: false } }), c.shipmentId)
      .run();
    expect((await act(r, c.caseId, { type: "payment_mode" })).body.error.code).toBe("ACTION_DISABLED");
    r.api.tms.unserviceable.add("560099");
    const pin = await act(r, c.caseId, { ...address, pincode: "560099" });
    expect([pin.status, pin.body.error.code]).toEqual([422, "NOT_SERVICEABLE"]);
    expect((await act(r, c.caseId, { type: "rto", reason: "not_wanted" })).status).toBe(400); // confirm is mandatory
    expect((await act(r, c.caseId, { type: "rto", reason: "not_wanted", confirm: true })).body.outcome).toBe("verified");
    expect((await act(r, c.caseId, reattempt)).body).toMatchObject({ outcome: "blocked", code: "RTO_TERMINAL" });
    expect(r.api.writes(c.n.awb).map((w) => w.actionType)).toEqual(["rto"]);
  });

  it("an uncertain write is not reported as done and is not blindly repeated", async () => {
    const r = await consoleRig();
    const c = await held(r);
    r.api.tms.injectWriteFault("timeout_after_apply");
    expect((await act(r, c.caseId, address)).body).toMatchObject({ outcome: "verified", reconciled: true });
    expect(r.api.writes(c.n.awb)).toHaveLength(1);
  });

  it("opt-out suppresses locally first, then no recovery write and no send", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const res = await act(r, c.caseId, { type: "opt_out" });
    expect(res.body.outcome).toBe("verified");
    expect((await r.conv(c.id))!.state).toBe("opted_out");
    const after = await act(r, c.caseId, reattempt);
    expect([after.status, after.body.error.code]).toEqual([409, "OPTED_OUT"]);
    expect(r.api.writes(c.n.awb).map((w) => w.actionType)).toEqual(["opt_out"]);
    const sup = await env.DB.prepare("SELECT source FROM customer_opt_outs WHERE tenant_id = ? AND shipment_id = ?").bind(r.tenant, c.shipmentId).first();
    expect(sup).toEqual({ source: "operator" });
  });
});
