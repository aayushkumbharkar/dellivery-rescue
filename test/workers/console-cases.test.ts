/** M5.1 queue filters + pagination; M5.2 / M4.4 / M6.8 case view, masking and audited reveal. Synthetic data only. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { consoleRig } from "./support/console-rig";

describe("case queue (M5.1)", () => {
  it("filters by brand, reason, status, language, escalated, opted-out and date, with server-side pagination", async () => {
    const r = await consoleRig();
    const a = await r.opened({ brand: "SynthKart", reason_code: "CUSTOMER_NOT_REACHABLE" });
    const b = await r.opened({ brand: "TestMart", reason_code: "COD_NOT_READY", customer: { name: "Synthetic Two", phone: "+919800000002", preferred_language: "hi" } });
    const c = await r.opened({ brand: "TestMart", reason_code: "ADDRESS_ISSUE" });
    await r.say(c.id, "STOP");
    await env.DB.prepare("UPDATE ndr_cases SET status = 'escalated' WHERE tenant_id = ? AND id = ?").bind(r.tenant, b.caseId).run();

    const list = async (q: string) => (await r.operator.call("GET", `/cases${q}`)).body;
    const ids = async (q: string) => (await list(q)).cases.map((x: { id: string }) => x.id).sort();
    const sorted = (...x: string[]) => x.sort();
    const brands = (await r.operator.call("GET", "/brands")).body.brands;
    const testMart = brands.find((x: { name: string }) => x.name === "TestMart").id;

    expect((await list("")).total).toBe(3);
    expect(await ids(`?brandId=${testMart}`)).toEqual(sorted(b.caseId, c.caseId));
    expect(await ids("?reason=COD_NOT_READY")).toEqual([b.caseId]);
    expect(await ids("?status=escalated")).toEqual([b.caseId]);
    expect(await ids("?language=hi")).toEqual([b.caseId]);
    expect(await ids("?escalated=true")).toEqual([b.caseId]);
    expect(await ids("?optedOut=true")).toEqual([c.caseId]);
    expect(await ids("?optedOut=false")).toEqual(sorted(a.caseId, b.caseId));
    expect((await list("?from=2026-12-23&to=2026-12-23")).total).toBe(3);
    expect((await list("?from=2026-12-24")).total).toBe(0);
    expect((await list("?to=2026-12-22")).total).toBe(0);

    const p1 = await list("?pageSize=2&page=1");
    const p2 = await list("?pageSize=2&page=2");
    expect([p1.total, p1.cases.length, p2.cases.length]).toEqual([3, 2, 1]);
    expect(new Set([...p1.cases, ...p2.cases].map((x) => x.id)).size).toBe(3);

    expect((await r.operator.call("GET", "/cases?pageSize=1000")).status).toBe(400);
    expect((await r.operator.call("GET", "/cases?from=2026-13-40")).status).toBe(400);
    expect((await r.operator.call("GET", "/cases?status=bogus")).body.error.code).toBe("BAD_REQUEST");
    expect(JSON.stringify(await list(""))).not.toMatch(/Synthetic (Person|Two)|\+91|Synthetic Lane/);
  });

  it("lists conversations that went silent mid-flow", async () => {
    const r = await consoleRig();
    const a = await r.opened();
    await r.opened();
    await r.say(a.id, "tomorrow evening please");
    expect((await r.operator.call("GET", "/cases?silent=true")).body.total).toBe(0);
    r.clock.set(r.clock.now() + 5 * 3_600_000);
    const lead = await r.login("ops_agent");
    expect((await lead.call("GET", "/cases?silent=true")).body.cases.map((x: { id: string }) => x.id)).toEqual([a.caseId]);
  });
});

describe("case view (M5.2, M4.4, M6.8)", () => {
  const PII = /Synthetic Person|\+9198|12 Rose Street|Blue Temple|560001/;

  it("shows conversation, structured fields, ledger and timeline with PII masked", async () => {
    const r = await consoleRig();
    const c = await r.opened({ reason_code: "ADDRESS_ISSUE" });
    await r.say(c.id, "12 Rose Street, near Blue Temple, pincode 560001");
    await r.say(c.id, "yes");
    const v = (await r.operator.call("GET", `/cases/${c.caseId}`)).body;
    expect(v.case).toMatchObject({ id: c.caseId, reason: "ADDRESS_ISSUE" });
    expect(v.customer).toMatchObject({ masked: true, name: "S*** P***" });
    expect(v.conversations[0].messages.length).toBeGreaterThan(2);
    expect(v.conversations[0].collectedFields).toBeTypeOf("object");
    expect(v.actions).toEqual([expect.objectContaining({ actionType: "address_update", status: "verified", createdBy: "agent" })]);
    expect(v.timeline.map((e: { eventType: string }) => e.eventType)).toEqual(expect.arrayContaining(["ndr_ingested", "conversation_started", "message_inbound", "intent_classified", "action_verified", "message_outbound"]));
    expect(JSON.stringify(v)).not.toMatch(PII);
  });

  it("only a lead can reveal, and every reveal is audited", async () => {
    const r = await consoleRig();
    const c = await r.opened();
    const audits = async () => (await env.DB.prepare("SELECT actor_id, target_id, detail_json FROM audit_events WHERE tenant_id = ? AND action = 'console.pii_reveal'").bind(r.tenant).all()).results;
    expect((await r.operator.call("POST", `/cases/${c.caseId}/reveal`, { reason: "quality_review" })).status).toBe(403);
    expect(await audits()).toHaveLength(0);
    const lead = await r.login("ops_lead");
    expect((await lead.call("POST", `/cases/${c.caseId}/reveal`, { reason: "because Synthetic Person asked" })).status).toBe(400);
    const res = await lead.call("POST", `/cases/${c.caseId}/reveal`, { reason: "customer_callback" });
    expect(res.status).toBe(200);
    expect(res.body.customer).toMatchObject({ masked: false, name: "Synthetic Person", address: { pincode: "560001" } });
    expect(res.body.conversations[0].messages[0].text).toBeTruthy();
    expect(await audits()).toEqual([{ actor_id: lead.userId, target_id: c.caseId, detail_json: JSON.stringify({ reason: "customer_callback" }) }]);
    expect(r.logs.join("\n")).not.toMatch(PII);
  });
});
