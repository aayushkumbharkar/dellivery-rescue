/** M3.1 / M5: starting a customer chat for a case that arrived through ingestion. Synthetic data, fake TMS only. */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { NdrIngestor } from "../../src/worker/ingest/ndr-ingestor";
import { credentialStore, ensureTenant } from "../../src/worker/tms/client-factory";
import type { TmsNdrEvent } from "../../src/shared/contracts/tms";
import { consoleRig } from "./support/console-rig";
import { WED_10_IST } from "./support/eval-rig";

type Rig = Awaited<ReturnType<typeof consoleRig>>;
const start = (r: Rig, caseId: string, op = r.operator) => op.call("POST", `/cases/${caseId}/chat`, {});
const count = async (sql: string, ...b: unknown[]) => (await env.DB.prepare(sql).bind(...b).first<{ n: number }>())!.n;
const conversations = (caseId: string) => count("SELECT COUNT(*) AS n FROM conversations WHERE case_id = ?", caseId);
const audits = (r: Rig, action: string) => count("SELECT COUNT(*) AS n FROM audit_events WHERE tenant_id = ? AND action = ?", r.tenant, action);

/** A case as the poller leaves it: ingested, with the tenant's stored credential and no conversation. */
async function polled(r: Rig, over: Partial<TmsNdrEvent> = {}, credential = true) {
  const n = r.api.addNdr(r.ndr(over));
  if (credential) await credentialStore(r.e).put(r.tenant, r.key, r.clock.now(), { activate: true });
  await new NdrIngestor(env.DB, { dataKeyB64: r.e.DATA_ENCRYPTION_KEY!, identityHmacKeyB64: r.e.IDENTITY_HMAC_KEY! }).ingest(r.tenant, [n], "poll", "open", r.clock.now());
  const row = await env.DB.prepare("SELECT c.id FROM ndr_cases c JOIN shipments s ON s.tenant_id = c.tenant_id AND s.id = c.shipment_id WHERE c.tenant_id = ? AND s.awb = ?").bind(r.tenant, n.awb).first<{ id: string }>();
  return { n, caseId: row!.id };
}
const openChat = async (r: Rig, path: string) => {
  const x = await r.app.request("/api/chat/conversation", { headers: { authorization: `Bearer ${path.slice(3)}` } }, r.e);
  return { status: x.status, body: (await x.json()) as { messages: { from: string; text: string }[] } };
};

describe("starting a customer chat from the console", () => {
  it("starts one chat for a polled case; the link shows the customer the opener", async () => {
    const r = await consoleRig({ role: "ops_lead" });
    const c = await polled(r);
    expect(await conversations(c.caseId)).toBe(0);
    const res = await start(r, c.caseId);
    expect([res.status, res.body.started]).toEqual([200, true]);
    expect(res.body.path).toMatch(/^\/c#/);
    const chat = await openChat(r, res.body.path);
    expect(chat.status).toBe(200);
    expect(chat.body.messages.map((m) => m.from)).toEqual(["agent"]);
    const row = await env.DB.prepare("SELECT channel, state FROM conversations WHERE case_id = ?").bind(c.caseId).first();
    expect(row).toEqual({ channel: "chat", state: "awaiting_reply" });
    expect(r.api.writes(c.n.awb)).toHaveLength(0);
    expect(await audits(r, "console.chat_started")).toBe(1);
    expect(await audits(r, "console.chat_link_issued")).toBe(1);
    expect(r.logs.join("\n")).not.toContain(res.body.path.slice(3, 23));
  });

  it("asking again returns a link to the same chat: no second opener", async () => {
    const r = await consoleRig({ role: "ops_lead" });
    const c = await polled(r);
    const all = await Promise.all([start(r, c.caseId), start(r, c.caseId)]);
    expect(all.map((x) => x.status)).toEqual([200, 200]);
    const again = await start(r, c.caseId);
    expect([again.status, again.body.started]).toEqual([200, false]);
    expect(await conversations(c.caseId)).toBe(1);
    expect((await openChat(r, again.body.path)).body.messages).toHaveLength(1);
  });

  it("needs a lead or admin, the case's own tenant and a usable link secret; refusals start nothing", async () => {
    const r = await consoleRig({ role: "ops_lead" });
    const c = await polled(r);
    expect((await start(r, c.caseId, await r.login("ops_agent"))).status).toBe(403);
    expect((await start(await consoleRig({ role: "ops_lead" }), c.caseId)).status).toBe(404);
    r.e.CHAT_LINK_SECRET = "c2hvcnQ=";
    expect((await start(r, c.caseId)).body.error.code).toBe("CONFIG_INVALID");
    expect(await conversations(c.caseId)).toBe(0);
  });

  it("without a stored credential it starts nothing", async () => {
    const r = await consoleRig({ role: "ops_lead" });
    const c = await polled(r, {}, false);
    const res = await start(r, c.caseId);
    expect([res.status, res.body.error.code]).toEqual([503, "CREDENTIAL_UNAVAILABLE"]);
    expect(await conversations(c.caseId)).toBe(0);
  });

  it("an opted-out customer gets no chat and no link, before or after a chat exists", async () => {
    const r = await consoleRig({ role: "ops_lead" });
    const c = await polled(r);
    expect((await start(r, c.caseId)).status).toBe(200);
    const id = (await env.DB.prepare("SELECT id FROM conversations WHERE case_id = ?").bind(c.caseId).first<{ id: string }>())!.id;
    await r.say(id, "STOP");
    const after = await start(r, c.caseId);
    expect([after.status, after.body.error.code]).toEqual([409, "OPTED_OUT"]);

    const d = await polled(r);
    r.api.tms.shipments.get(d.n.awb)!.opted_out = true;
    const res = await start(r, d.caseId);
    expect(res.status).toBe(409);
    expect(res.body.path).toBeUndefined();
    expect(await count("SELECT COUNT(*) AS n FROM messages m JOIN conversations v ON v.id = m.conversation_id WHERE v.case_id = ?", d.caseId)).toBe(0);
  });

  it("a finished chat gets no new link", async () => {
    const r = await consoleRig({ role: "ops_lead" });
    const c = await polled(r);
    await start(r, c.caseId);
    const id = (await env.DB.prepare("SELECT id FROM conversations WHERE case_id = ?").bind(c.caseId).first<{ id: string }>())!.id;
    await r.say(id, "please come tomorrow evening");
    await r.say(id, "yes");
    expect((await r.conv(id))!.state).toBe("verified_closed");
    expect((await start(r, c.caseId)).body.error.code).toBe("CONVERSATION_CLOSED");
  });

  it("works for a production tenant with contact-scoped opt-out", async () => {
    const tenant = `tnt_prod_${crypto.randomUUID().slice(0, 8)}`;
    await ensureTenant(env.DB, tenant, "production", "Synthetic", WED_10_IST, "TMS_TENANT_ID");
    const r = await consoleRig({ role: "admin", tenant, kind: "production" });
    const c = await polled(r);
    const res = await start(r, c.caseId);
    expect(res.status).toBe(200);
    expect((await openChat(r, res.body.path)).body.messages).toHaveLength(1);
  });
});

describe("release while an address was being collected", () => {
  it("the next message is read as a normal message, not stored as an address line", async () => {
    const r = await consoleRig();
    const c = await r.opened({ reason_code: "ADDRESS_ISSUE" });
    await r.say(c.id, "address galat hai");
    const before = (await env.DB.prepare("SELECT state, awaiting_field FROM conversations WHERE id = ?").bind(c.id).first<{ state: string; awaiting_field: string | null }>())!;
    expect(before.state).toBe("collecting_fields");
    await r.operator.call("POST", `/conversations/${c.id}/takeover`, {});
    await r.operator.call("POST", `/conversations/${c.id}/release`, {});
    expect((await r.conv(c.id))!.state).toBe("awaiting_reply");
    await r.say(c.id, "please deliver tomorrow evening");
    const after = (await env.DB.prepare("SELECT state, collected_fields_json FROM conversations WHERE id = ?").bind(c.id).first<{ state: string; collected_fields_json: string }>())!;
    expect(after.state).toBe("awaiting_confirmation");
    expect(JSON.parse(after.collected_fields_json)).not.toMatchObject({ line1: true });
  });
});
