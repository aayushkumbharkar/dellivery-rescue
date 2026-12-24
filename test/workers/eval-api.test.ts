/**
 * Stage 3 evaluator API, end to end inside workerd with local D1 and the real
 * Durable Objects. The TMS is a deterministic fetch-level fake (synthetic data);
 * the provider is MockProvider behind a spy. Covers: exact contract, eligibility
 * (closed / unknown reason / no contact / opted out / RTO / existing booking),
 * persistence and encryption at rest, resume, tenant isolation, explicit tenant
 * credentials and rotation, takeover, concurrent turns, privacy sentinels in
 * provider requests, logs and D1, multilingual replies.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { releaseConversation, takeoverConversation } from "../../src/worker/conversations/service";
import { createApp } from "../../src/worker/index";
import { nextCounter, post, rig, WED_10_IST } from "./support/eval-rig";
import { findSentinels, SENTINEL } from "../support/sentinels";

const CV_ID = /^cv_[A-Za-z0-9_-]{22}$/;

const texts = (b: { messages: { text: string }[] }) => b.messages.map((m) => m.text);
const convRow = (tenant: string, id: string) =>
  env.DB.prepare("SELECT * FROM conversations WHERE tenant_id = ? AND id = ?").bind(tenant, id).first<Record<string, unknown>>();
const timeline = async (tenant: string, id: string) =>
  (await env.DB.prepare("SELECT event_type, detail_json FROM shipment_timeline WHERE tenant_id = ? AND conversation_id = ? ORDER BY id").bind(tenant, id).all<{ event_type: string; detail_json: string }>()).results;
const caseOf = (tenant: string, awb: string) =>
  env.DB.prepare("SELECT c.* FROM ndr_cases c JOIN shipments s ON s.tenant_id = c.tenant_id AND s.id = c.shipment_id WHERE c.tenant_id = ? AND s.awb = ?").bind(tenant, awb).first<Record<string, unknown>>();

describe("evaluator API: eligible conversation, exact contract, verified action", () => {
  it("start -> readback -> 'Yes, correct' -> verified reattempt; exact response keys; one write", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr());
    const s = await r.start(n.awb);
    expect(s.status).toBe(200);
    expect(Object.keys(s.body).sort()).toEqual(["conversation_id", "messages"]);
    expect(s.body.conversation_id).toMatch(CV_ID);
    expect(s.body.messages).toHaveLength(1);
    expect(Object.keys(s.body.messages[0]!)).toEqual(["text"]);
    expect(s.body.messages[0]!.text).toMatch(/couldn't deliver/);

    const t1 = await r.say(s.body.conversation_id, "Sorry I missed the call. Please come tomorrow evening.");
    expect(t1.status).toBe(200);
    expect(Object.keys(t1.body)).toEqual(["messages"]);
    expect(texts(t1.body)).toHaveLength(1);
    expect(texts(t1.body)[0]).toMatch(/Thursday, 24 Dec/);
    expect(texts(t1.body)[0]!.trim().endsWith("?")).toBe(true);
    expect(r.api.writes()).toHaveLength(0); // readback first, never a write before confirmation

    const t2 = await r.say(s.body.conversation_id, "Yes, correct");
    expect(t2.status).toBe(200);
    expect(texts(t2.body)[0]).toMatch(/^Done/);
    expect(r.api.writes(n.awb)).toHaveLength(1);
    expect(r.api.tms.shipments.get(n.awb)!.next_attempt).toEqual({ date: "2026-12-24", slot: "evening" });

    // A repeated "yes" never writes again.
    const t3 = await r.say(s.body.conversation_id, "Yes, correct");
    expect(texts(t3.body)).toEqual([]);
    expect(r.api.writes(n.awb)).toHaveLength(1);

    const conv = (await convRow(r.tenant, s.body.conversation_id))!;
    expect(conv.state).toBe("verified_closed");
    expect(conv.confirmation_status).toBe("confirmed");
    expect(conv.reminder_status).toBe("cancelled");
    expect(conv.script).toBe("latin");
    const c = (await caseOf(r.tenant, n.awb))!;
    expect(c).toMatchObject({ status: "resolved", outcome: "reattempt_scheduled", eligibility: "eligible" });
    const ship = await env.DB.prepare("SELECT status, next_attempt_date, next_attempt_slot FROM shipments WHERE tenant_id = ? AND awb = ?").bind(r.tenant, n.awb).first();
    expect(ship).toEqual({ status: "REATTEMPT_SCHEDULED", next_attempt_date: "2026-12-24", next_attempt_slot: "evening" });
    const ev = (await timeline(r.tenant, s.body.conversation_id)).map((t) => t.event_type);
    for (const e of ["conversation_started", "message_outbound", "reminder_scheduled", "message_inbound", "intent_classified", "readback_sent", "customer_confirmed", "action_verified", "conversation_closed"]) {
      expect(ev, e).toContain(e);
    }
  });

  it("persists across requests and app instances; turns use the conversation's stored, encrypted credential", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr());
    const s = await r.start(n.awb);
    // A brand-new app instance (as after a Worker restart) continues the same conversation.
    const fresh = createApp(r.deps);
    const res = await fresh.request(`/api/eval/conversations/${s.body.conversation_id}/messages`, post({ text: "please come tomorrow morning" }), r.e);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { messages: { text: string }[] }).messages[0]!.text).toMatch(/morning/);
    const yes = await createApp(r.deps).request(`/api/eval/conversations/${s.body.conversation_id}/messages`, post({ text: "Yes, correct" }), r.e);
    expect(((await yes.json()) as { messages: { text: string }[] }).messages[0]!.text).toMatch(/^Done/);
    // Every TMS request (start and turn) used the supplied key; the turn decrypted it server-side.
    expect(r.api.requests.length).toBeGreaterThan(2);
    expect(r.api.requests.every((q) => q.bearer === r.key)).toBe(true);
    // Encrypted at rest: the key, the message bodies and the customer never appear in plaintext.
    const cred = await env.DB.prepare("SELECT key_ciphertext, key_fingerprint, expires_at FROM tms_credentials WHERE tenant_id = ?").bind(r.tenant).all<Record<string, unknown>>();
    expect(JSON.stringify(cred.results)).not.toContain(r.key);
    const msgs = await env.DB.prepare("SELECT body_ct, masked_body, seq FROM messages WHERE tenant_id = ? AND conversation_id = ? ORDER BY seq").bind(r.tenant, s.body.conversation_id).all<{ body_ct: string; masked_body: string | null; seq: number }>();
    expect(msgs.results.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    for (const m of msgs.results) {
      expect(m.body_ct.startsWith("v1.")).toBe(true);
      expect(m.body_ct).not.toMatch(/morning|deliver/i);
      expect(m.masked_body).toBeNull();
    }
    const conv = (await convRow(r.tenant, s.body.conversation_id))!;
    expect(String(conv.state_ct).startsWith("v1.")).toBe(true);
    expect(String(conv.customer_ct).startsWith("v1.")).toBe(true);
    expect(JSON.stringify(conv)).not.toContain("Synthetic Person");
    expect(JSON.stringify(conv)).not.toContain(n.address.line1);
  });

  it("starting again resumes the same conversation (no second opener once the customer replied)", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr());
    const a = await r.start(n.awb);
    const b = await r.start(n.awb);
    expect(b.body.conversation_id).toBe(a.body.conversation_id);
    expect(texts(b.body)).toEqual(texts(a.body)); // opener re-served, not re-sent
    await r.say(a.body.conversation_id, "tomorrow morning please");
    const c = await r.start(n.awb);
    expect(c.body).toEqual({ conversation_id: a.body.conversation_id, messages: [] });
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM conversations c JOIN shipments s ON s.tenant_id = c.tenant_id AND s.id = c.shipment_id WHERE c.tenant_id = ? AND s.awb = ?").bind(r.tenant, n.awb).first<{ n: number }>();
    expect(count!.n).toBe(1);
    const outbound = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND conversation_id = ? AND direction = 'outbound'").bind(r.tenant, a.body.conversation_id).first<{ n: number }>();
    expect(outbound!.n).toBe(2); // opener + readback only
  });

  it("R1 on resume: once the TMS reports the NDR closed, starting again returns no messages", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr());
    const a = await r.start(n.awb);
    expect(texts(a.body)).toHaveLength(1);
    r.api.ndrs.get(n.awb)!.status = "closed";
    const b = await r.start(n.awb);
    expect(b.body).toEqual({ conversation_id: a.body.conversation_id, messages: [] });
  });

  it("concurrent starts for one AWB create exactly one conversation", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr());
    const [a, b] = await Promise.all([r.start(n.awb), r.start(n.awb)]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.conversation_id).toBe(b.body.conversation_id);
  });

  it("concurrent confirmations are serialized: exactly one TMS write", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr());
    const s = await r.start(n.awb);
    await r.say(s.body.conversation_id, "tomorrow evening please");
    const results = await Promise.all([r.say(s.body.conversation_id, "Yes, correct"), r.say(s.body.conversation_id, "Yes, correct"), r.say(s.body.conversation_id, "yes")]);
    for (const x of results) expect([200, 409]).toContain(x.status);
    expect(results.filter((x) => x.status === 200 && texts(x.body).some((t) => /^Done/.test(t)))).toHaveLength(1);
    expect(r.api.writes(n.awb)).toHaveLength(1);
  });
});

describe("evaluator API: eligibility before the first message (R1-R3)", () => {
  async function expectSilent(r: ReturnType<typeof rig>, awb: string, state: string, code: string) {
    const s = await r.start(awb);
    expect(s.status).toBe(200);
    expect(s.body.conversation_id).toMatch(CV_ID);
    expect(s.body.messages).toEqual([]);
    const conv = (await convRow(r.tenant, s.body.conversation_id))!;
    expect(conv).toMatchObject({ state, eligibility_code: code, state_ct: null, customer_ct: null });
    const follow = await r.say(s.body.conversation_id, "Yes please deliver tomorrow morning");
    expect(follow).toEqual({ status: 200, body: { messages: [] } });
    expect(r.spy.requests).toHaveLength(0); // no AI call
    expect(r.api.writes()).toHaveLength(0); // no writes
    const out = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND conversation_id = ? AND direction = 'outbound'").bind(r.tenant, s.body.conversation_id).first<{ n: number }>();
    expect(out!.n).toBe(0);
    const job = await env.DB.prepare("SELECT COUNT(*) AS n FROM reminder_jobs WHERE tenant_id = ? AND conversation_id = ?").bind(r.tenant, s.body.conversation_id).first<{ n: number }>();
    expect(job!.n).toBe(0); // never a reminder
    return s.body.conversation_id;
  }

  it("closed NDR: no outreach; case closed with a timeline reason", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr(), { status: "closed" });
    const id = await expectSilent(r, n.awb, "ineligible", "NDR_CLOSED");
    expect(await caseOf(r.tenant, n.awb)).toMatchObject({ status: "closed", eligibility: "ineligible", eligibility_code: "NDR_CLOSED" });
    const t = await timeline(r.tenant, id);
    expect(t.find((x) => x.event_type === "policy_denied")?.detail_json).toContain("NDR_CLOSED");
  });

  it("NDR status missing from the lookup: Ops review, no outreach", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr(), { status: null });
    await expectSilent(r, n.awb, "needs_ops_review", "NDR_STATUS_UNKNOWN");
  });

  it.each([
    ["unknown", "SOMETHING_NEW", "SOMETHING_NEW"],
    ["empty", "", ""],
    ["malformed", "addr issue!!", "addr issue!!"],
  ])("R2 %s reason code: quarantined for Ops with the original code preserved", async (_n, code, raw) => {
    const r = rig();
    const n = r.api.addNdr(r.ndr({ reason_code: code }));
    const id = await expectSilent(r, n.awb, "needs_ops_review", "UNKNOWN_REASON_CODE");
    expect(await caseOf(r.tenant, n.awb)).toMatchObject({ reason_code: "UNKNOWN", reason_code_raw: raw, status: "needs_ops_review", eligibility: "needs_ops_review" });
    expect((await timeline(r.tenant, id)).some((t) => t.event_type === "escalated_to_ops")).toBe(true);
  });

  it.each([["12345"], [""], ["not a phone"]])("R3 unusable phone %j: case persisted for Ops, no outbound", async (phone) => {
    const r = rig();
    const n = r.api.addNdr(r.ndr({ customer: { name: "Synthetic Person", phone, preferred_language: "en" } }));
    await expectSilent(r, n.awb, "needs_ops_review", "NO_CONTACT");
    expect(await caseOf(r.tenant, n.awb)).toMatchObject({ status: "needs_ops_review", eligibility_code: "NO_CONTACT" });
    const ship = await env.DB.prepare("SELECT customer_id FROM shipments WHERE tenant_id = ? AND awb = ?").bind(r.tenant, n.awb).first();
    expect(ship).toEqual({ customer_id: null }); // never a fabricated identity
  });

  it("shipment already opted out at the TMS: no outreach", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr(), { shipment: { opted_out: true } });
    await expectSilent(r, n.awb, "ineligible", "SHIPMENT_OPTED_OUT");
  });

  it("verified RTO at the TMS: no outreach and no mutation", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr(), { shipment: { status: "RTO_CONFIRMED" } });
    await expectSilent(r, n.awb, "ineligible", "SHIPMENT_RTO");
  });

  it("an existing booking goes to Ops review (never silently overwritten)", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr(), { shipment: { next_attempt: { date: "2026-12-24", slot: "morning" } } });
    await expectSilent(r, n.awb, "needs_ops_review", "BOOKING_EXISTS");
  });

  it("unknown AWB: 404 NDR_NOT_FOUND; rejected key: 401 and nothing stored", async () => {
    const r = rig();
    const nf = await r.start("SYN_DOES_NOT_EXIST");
    expect(nf).toEqual({ status: 404, body: { error: { code: "NDR_NOT_FOUND", message: expect.any(String) } } });
    r.api.validKeys = new Set(["sk_test_FAKE_only_this_one"]);
    const n = r.api.addNdr(r.ndr());
    const bad = await r.start(n.awb, "sk_test_FAKE_wrong");
    expect(bad.status).toBe(401);
    expect(bad.body.error!.code).toBe("TMS_UNAUTHORIZED");
    expect(JSON.stringify(bad.body)).not.toContain("sk_test_FAKE_wrong");
    const kept = await env.DB.prepare("SELECT COUNT(*) AS n FROM ndr_cases c JOIN shipments s ON s.tenant_id = c.tenant_id AND s.id = c.shipment_id WHERE s.awb = ?").bind(n.awb).first<{ n: number }>();
    expect(kept!.n).toBe(0);
  });
});

describe("evaluator API: opt-out, takeover, tenants, credentials", () => {
  it("STOP: suppression recorded (evaluator shipment scope), no further messages, reminder cancelled, no TMS write", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr());
    const s = await r.start(n.awb);
    const stop = await r.say(s.body.conversation_id, "STOP");
    expect(stop.status).toBe(200);
    expect(r.api.writes(n.awb).every((w) => w.actionType === "opt_out")).toBe(true);
    const after = await r.say(s.body.conversation_id, "actually deliver tomorrow");
    expect(texts(after.body)).toEqual([]);
    const opt = await env.DB.prepare("SELECT scope, source FROM customer_opt_outs WHERE tenant_id = ?").bind(r.tenant).all<{ scope: string; source: string }>();
    expect(opt.results).toContainEqual({ scope: "shipment", source: "stop_command" });
    expect((await convRow(r.tenant, s.body.conversation_id))!).toMatchObject({ state: "opted_out", reminder_status: "cancelled" });
    // Starting again for the same AWB never re-contacts.
    expect(texts((await r.start(n.awb)).body)).toEqual([]);
  });

  it("human takeover: the agent stays silent; released conversations resume", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr());
    const s = await r.start(n.awb);
    await env.DB.prepare("INSERT OR IGNORE INTO users (id, tenant_id, email_hmac, display_name, role, created_at) VALUES (?, ?, ?, ?, 'ops_agent', ?)")
      .bind("usr_ops_1", r.tenant, "e".repeat(64), "Ops One", WED_10_IST)
      .run();
    expect(await takeoverConversation(r.e, r.deps, r.tenant, s.body.conversation_id, "usr_ops_1")).toBe(true);
    const during = await r.say(s.body.conversation_id, "tomorrow evening please");
    expect(texts(during.body)).toEqual([]);
    expect(r.spy.requests).toHaveLength(0);
    expect((await convRow(r.tenant, s.body.conversation_id))!).toMatchObject({ state: "human_takeover", reminder_status: "cancelled" });
    expect(await releaseConversation(r.e, r.deps, r.tenant, s.body.conversation_id, "usr_ops_1")).toBe(true);
    const back = await r.say(s.body.conversation_id, "tomorrow evening please");
    expect(texts(back.body)[0]).toMatch(/evening/);
  });

  it("tenant isolation: another evaluator tenant cannot read or continue the conversation", async () => {
    const a = rig({ tenant: "tnt_eval_iso_a" });
    const n = a.api.addNdr(a.ndr());
    const s = await a.start(n.awb);
    const b = rig({ tenant: "tnt_eval_iso_b" });
    const res = await b.app.request(`/api/eval/conversations/${s.body.conversation_id}/messages`, post({ text: "Yes, correct" }), b.e);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: "CONVERSATION_NOT_FOUND", message: expect.any(String) } });
  });

  it("R4: a key registered to one tenant is refused for another (409), never re-homed", async () => {
    const a = rig({ tenant: "tnt_eval_owner_a" });
    const n = a.api.addNdr(a.ndr());
    expect((await a.start(n.awb)).status).toBe(200);
    const b = rig({ tenant: "tnt_eval_owner_b" });
    b.api.addNdr(n);
    const res = await b.start(n.awb, a.key);
    expect(res.status).toBe(409);
    expect(res.body.error!.code).toBe("CREDENTIAL_TENANT_CONFLICT");
  });

  it("R4: key rotation keeps the tenant; existing conversations keep their own credential", async () => {
    const r = rig({ tenant: "tnt_eval_rotation" });
    const n1 = r.api.addNdr(r.ndr());
    const n2 = r.api.addNdr(r.ndr());
    const s1 = await r.start(n1.awb, r.key);
    const rotated = `sk_test_FAKE_rotated_${crypto.randomUUID()}`;
    const s2 = await r.start(n2.awb, rotated);
    expect(s2.status).toBe(200);
    const tenants = await env.DB.prepare("SELECT DISTINCT tenant_id FROM conversations WHERE id IN (?, ?)").bind(s1.body.conversation_id, s2.body.conversation_id).all<{ tenant_id: string }>();
    expect(tenants.results).toEqual([{ tenant_id: "tnt_eval_rotation" }]);
    await r.say(s1.body.conversation_id, "tomorrow evening please");
    await r.say(s2.body.conversation_id, "tomorrow evening please");
    r.api.requests.length = 0;
    // Confirmations write + verify through each conversation's OWN credential.
    expect(texts((await r.say(s1.body.conversation_id, "Yes, correct")).body)[0]).toMatch(/^Done/);
    expect(texts((await r.say(s2.body.conversation_id, "Yes, correct")).body)[0]).toMatch(/^Done/);
    const byPath = (awb: string) => r.api.requests.filter((q) => q.path.includes(awb)).map((q) => q.bearer);
    expect(new Set(byPath(n1.awb))).toEqual(new Set([r.key]));
    expect(new Set(byPath(n2.awb))).toEqual(new Set([rotated]));
  });
});

describe("evaluator API: privacy boundary (sentinels) and multilingual replies", () => {
  it("no name, phone, address, landmark or PIN reaches the provider, the logs or plaintext D1 columns", async () => {
    const r = rig();
    const sentinelNdr = () =>
      r.api.addNdr(
        r.ndr({
          customer: { name: SENTINEL.name, phone: SENTINEL.phone, preferred_language: "en" },
          address: { line1: SENTINEL.line1, landmark: SENTINEL.landmark, city: SENTINEL.city, pincode: SENTINEL.pincode },
        }),
      );
    // Two conversations, each on its own evaluator key: seven back-to-back turns on ONE key exceed
    // its TMS budget (TMS_RATE_LIMIT_PER_MINUTE=20; each turn reads the NDR and shipment fresh before
    // and the NDR again before its reply) and would correctly answer 503 TMS_RATE_LIMITED.
    const key2 = `sk_test_FAKE_${crypto.randomUUID()}`;
    const convA = (await r.start(sentinelNdr().awb)).body.conversation_id;
    const convB = (await r.start(sentinelNdr().awb, key2)).body.conversation_id;
    const turns = [
      `This is ${SENTINEL.name}, call me on ${SENTINEL.phone}. Deliver to ${SENTINEL.line1} near ${SENTINEL.landmark}, ${SENTINEL.pincode}`,
      `मेरा नाम ${SENTINEL.name} है, पता ${SENTINEL.line1}, ${SENTINEL.landmark} के पास, पिन ${SENTINEL.pincode}, फ़ोन ${SENTINEL.phone}`,
      `என் பெயர் ${SENTINEL.name}, முகவரி ${SENTINEL.line1}, ${SENTINEL.landmark} அருகில், பின் ${SENTINEL.pincode}`,
      `Mera naam ${SENTINEL.name} hai, kal subah ${SENTINEL.line1} pe bhej do, email ${SENTINEL.email}`,
      // Intent + PII in one message: the intent reaches the model, the PII is tokenized or withheld.
      `Please come tomorrow evening, ring me on ${SENTINEL.phone}`,
      `कल शाम को भेज दीजिए, ${SENTINEL.landmark} के पास, फ़ोन ${SENTINEL.phone}`,
      `I want to pay online. I am ${SENTINEL.name} from ${SENTINEL.city}`,
    ];
    for (const [i, t] of turns.entries()) {
      const res = await r.say(i < 4 ? convA : convB, t);
      expect({ status: res.status, code: res.body.error?.code ?? null }).toEqual({ status: 200, code: null });
    }
    expect(r.spy.requests.length).toBeGreaterThan(0);
    expect(findSentinels(JSON.stringify(r.spy.requests))).toEqual([]);
    expect(findSentinels(r.logs.join("\n"))).toEqual([]);
    expect(r.logs.join("\n")).not.toContain(r.key);
    expect(r.logs.join("\n")).not.toContain(key2);
    const plain = await env.DB.prepare(
      `SELECT c.state, c.language, c.script, c.workflow_stage, c.awaiting_field, c.collected_fields_json, c.reason_code, c.eligibility_code,
              m.masked_body, m.language AS ml, t.detail_json
       FROM conversations c LEFT JOIN messages m ON m.tenant_id = c.tenant_id AND m.conversation_id = c.id
       LEFT JOIN shipment_timeline t ON t.tenant_id = c.tenant_id AND t.conversation_id = c.id
       WHERE c.tenant_id = ? AND c.id IN (?, ?)`,
    )
      .bind(r.tenant, convA, convB)
      .all();
    expect(plain.results.length).toBeGreaterThan(0);
    expect(findSentinels(JSON.stringify(plain.results))).toEqual([]);
  });

  it.each([
    ["hi", "माफ़ कीजिए, फ़ोन बंद था। कल शाम को भेज दीजिए।", /[\u0900-\u097F]/],
    ["ta", "ஆம் வேண்டும். நாளை மறுநாள் மதியம் வாருங்கள்.", /[\u0B80-\u0BFF]/],
    ["hinglish", "Haan chahiye. parso subah mein aa jao bhaiya", /Sahi hai\?$/],
  ] as const)("%s: opener in the preferred language, readback in the customer's language and script", async (lang, text, re) => {
    const r = rig();
    const n = r.api.addNdr(r.ndr({ customer: { name: "Synthetic Person", phone: `+9197${String(nextCounter()).slice(-8).padStart(8, "0")}`, preferred_language: lang === "hinglish" ? "en" : lang } }));
    const s = await r.start(n.awb);
    if (lang !== "hinglish") expect(texts(s.body)[0]).toMatch(re);
    const t1 = await r.say(s.body.conversation_id, text);
    expect(texts(t1.body)).toHaveLength(1);
    expect(texts(t1.body)[0]).toMatch(re);
    expect((await convRow(r.tenant, s.body.conversation_id))!.script).toBe(lang === "hi" ? "devanagari" : lang === "ta" ? "tamil" : "latin");
  });
});
