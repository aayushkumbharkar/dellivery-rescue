/**
 * Stage 3 LIVE, READ-ONLY regression (opt-in: npm run test:live:stage3:readonly).
 *
 * Closed-case suppression against the live sandbox TMS, with a HARD write block: any
 * non-GET request to the TMS is refused locally before it is sent (and fails the test),
 * so this suite cannot create, book, opt out or otherwise mutate a shipment.
 *
 *  1. Fresh start on a closed sandbox NDR: valid id, no messages, ineligible / NDR_CLOSED.
 *  2. Restart of a conversation whose NDR is now closed: the conversation was opened (opener
 *     stored) while the case was observed open. That earlier state is SEEDED in local D1,
 *     because closing a sandbox NDR would be a write. Starting again with the live lookup
 *     (closed) returns NO messages, not even the stored opener, twice.
 *  3. A customer message on that conversation: the pre-turn eligibility gate reads the live
 *     NDR and shipment (GET only); the turn is silent and recorded (confirmed closed, or Ops
 *     on an NDR/shipment disagreement). No AI call, no write.
 *
 * The key is never printed; evidence is counts, codes and shapes only.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { systemClock } from "../../src/domain/time/ist";
import { CreateConversationResponseSchema } from "../../src/shared/contracts/eval";
import type { TmsNdrEvent } from "../../src/shared/contracts/tms";
import { HttpTmsClient } from "../../src/tms/http-client";
import type { ServiceDeps } from "../../src/worker/conversations/service";
import { ConversationRepository, newConversationId } from "../../src/worker/db/conversation-repo";
import type { AppEnv } from "../../src/worker/env";
import { createApp } from "../../src/worker/index";
import { brandIdFor, caseIdFor, NdrIngestor, shipmentIdFor } from "../../src/worker/ingest/ndr-ingestor";
import { DurableRateGate, keyGateStub } from "../../src/worker/tms/durable-rate-gate";

const KEY = env.LIVE_TMS_API_KEY;
const BASE = env.LIVE_TMS_BASE_URL;
const EVAL_TENANT = `live_ro_${env.LIVE_TMS_TENANT_ID.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
const requests: { method: string; path: string; status: number }[] = [];
const blocked: string[] = [];
const evidence: Record<string, unknown> = {};

/** GET only. Anything else is refused locally and recorded (never sent to the TMS). */
const readOnlyFetch: typeof fetch = async (input, init) => {
  const method = (init?.method ?? "GET").toUpperCase();
  const path = new URL(String(input)).pathname.replace(/\/v1\/shipments\/[^/]+/, "/v1/shipments/{awb}");
  if (method !== "GET") {
    blocked.push(`${method} ${path}`);
    return new Response(JSON.stringify({ error: { code: "BLOCKED_BY_READ_ONLY_TEST" } }), { status: 599, headers: { "content-type": "application/json" } });
  }
  const res = await fetch(input, init);
  requests.push({ method, path, status: res.status });
  return res;
};

const deps: ServiceDeps = { clock: systemClock, fetch: readOnlyFetch, logSink: () => undefined, lockWaitMs: 30_000 };
const app = createApp(deps);
const e = () => ({ ...env, EVAL_API_ENABLED: "true", EVAL_TENANT_ID: EVAL_TENANT, TMS_BASE_URL: BASE }) as AppEnv;
const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function start(awb: string) {
  const r = await app.request("/api/eval/conversations", post({ awb, tms_api_key: KEY }), e());
  const json = await r.json();
  return { status: r.status, parsed: CreateConversationResponseSchema.safeParse(json), raw: json as Record<string, unknown> };
}

async function closedNdrs(n: number): Promise<TmsNdrEvent[]> {
  const { stub } = await keyGateStub(env.TMS_KEY_GATE, env.IDENTITY_HMAC_KEY!, KEY);
  const c = new HttpTmsClient({ baseUrl: BASE, apiKey: KEY, gate: new DurableRateGate(stub), priority: "interactive", fetch: readOnlyFetch, timeoutMs: 15_000 });
  const page = await c.listNdr("closed", 1, Math.max(5, n));
  expect(page.kind).toBe("ok");
  const data = page.kind === "ok" ? (page.value.data as TmsNdrEvent[]) : [];
  expect(data.length, "the sandbox lists enough closed NDRs").toBeGreaterThanOrEqual(n);
  return data.slice(0, n);
}

describe.sequential("Stage 3 live, read-only: closed-case suppression", () => {
  let ndrs: TmsNdrEvent[] = [];
  let convB = "";

  it("fresh start on a closed NDR: valid id, no messages, ineligible / NDR_CLOSED, no write", async () => {
    ndrs = await closedNdrs(2);
    const s = await start(ndrs[0]!.awb);
    expect(s.status).toBe(200);
    expect(s.parsed.success).toBe(true);
    expect(Object.keys(s.raw).sort()).toEqual(["conversation_id", "messages"]);
    expect(s.parsed.data!.messages).toEqual([]);
    const conv = await env.DB.prepare("SELECT state, eligibility_code FROM conversations WHERE tenant_id = ? AND id = ?").bind(EVAL_TENANT, s.parsed.data!.conversation_id).first();
    expect(conv).toEqual({ state: "ineligible", eligibility_code: "NDR_CLOSED" });
    expect(blocked).toEqual([]);
    evidence.freshClosed = { status: 200, messages: 0, state: "ineligible", code: "NDR_CLOSED" };
  });

  it("restart after the NDR closed: the stored opener is NOT re-served (twice), no write", async () => {
    const ndr = ndrs[1]!;
    const now = Date.now();
    const tenant = EVAL_TENANT; // created by the first start (ensureTenant)
    // Seed the earlier state: the case was observed OPEN and a conversation opened with a stored opener.
    await new NdrIngestor(env.DB, { dataKeyB64: env.DATA_ENCRYPTION_KEY!, identityHmacKeyB64: env.IDENTITY_HMAC_KEY! }).ingest(tenant, [ndr], "eval", "open", now - 60_000);
    const caseId = await caseIdFor(tenant, ndr.ndr_id);
    expect((await env.DB.prepare("SELECT tms_status FROM ndr_cases WHERE tenant_id = ? AND id = ?").bind(tenant, caseId).first<{ tms_status: string }>())!.tms_status).toBe("open");
    const repo = new ConversationRepository(env.DB, env.DATA_ENCRYPTION_KEY!);
    const id = newConversationId();
    convB = id;
    // The evaluator credential stored (encrypted) by the first start: the conversation's own key.
    const cred = await env.DB.prepare("SELECT id FROM tms_credentials WHERE tenant_id = ? ORDER BY created_at LIMIT 1").bind(tenant).first<{ id: string }>();
    expect(cred).not.toBeNull();
    const opener = await repo.messageStmt(tenant, id, { direction: "outbound", sender: "agent", text: "Seeded opener (synthetic, local only)", masked: null, language: "en", at: now - 60_000 });
    await env.DB.batch([
      repo.insertStmt({
        id, tenant_id: tenant, case_id: caseId, shipment_id: await shipmentIdFor(tenant, ndr.awb), channel: "eval", state: "awaiting_reply", language: "en", script: "latin",
        state_ct: null, customer_ct: null, brand_id: await brandIdFor(tenant, ndr.brand), credential_id: cred!.id, contact_hmac: null, reason_code: "CUSTOMER_NOT_REACHABLE",
        eligibility_code: null, workflow_stage: "none", awaiting_field: null, collected_fields_json: "{}", confirmation_status: "none",
        last_inbound_at: null, last_outbound_at: now - 60_000, created_at: now - 60_000, updated_at: now - 60_000,
      }),
      opener.stmt,
    ]);

    const getsBefore = requests.length;
    const first = await start(ndr.awb);
    const second = await start(ndr.awb);
    for (const r of [first, second]) {
      expect(r.status).toBe(200);
      expect(r.parsed.data).toEqual({ conversation_id: id, messages: [] });
    }
    expect((await env.DB.prepare("SELECT tms_status FROM ndr_cases WHERE tenant_id = ? AND id = ?").bind(tenant, caseId).first<{ tms_status: string }>())!.tms_status).toBe("closed");
    expect(blocked).toEqual([]);
    expect(requests.slice(getsBefore).every((q) => q.method === "GET")).toBe(true);
    evidence.restartClosed = { starts: 2, sameConversation: true, messages: [0, 0], caseObserved: "closed", tmsRequests: requests.length - getsBefore };
  });

  it("a customer message on that conversation: fresh live eligibility -> silent, recorded, no AI call, no write", async () => {
    const getsBefore = requests.length;
    const r = await app.request(`/api/eval/conversations/${convB}/messages`, post({ text: "Please deliver tomorrow evening" }), e());
    const body = (await r.json()) as { messages?: unknown[]; error?: { code?: string } };
    expect(r.status).toBe(200);
    expect(body).toEqual({ messages: [] });
    const row = await env.DB.prepare("SELECT state, eligibility_code FROM conversations WHERE tenant_id = ? AND id = ?").bind(EVAL_TENANT, convB).first<{ state: string; eligibility_code: string }>();
    // Confirmed closed (the shipment agrees) or a disagreement escalated to Ops: never a reply, never a guess.
    expect(["ineligible:NDR_CLOSED", "needs_ops_review:NDR_SHIPMENT_CONFLICT", "needs_ops_review:SHIPMENT_NOT_FOUND"]).toContain(`${row!.state}:${row!.eligibility_code}`);
    const inbound = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND conversation_id = ? AND direction = 'inbound' AND body_ct LIKE 'v1.%'").bind(EVAL_TENANT, convB).first<{ n: number }>();
    expect(inbound!.n).toBe(1);
    const outbound = await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND conversation_id = ? AND direction = 'outbound'").bind(EVAL_TENANT, convB).first<{ n: number }>();
    expect(outbound!.n).toBe(1); // the seeded opener only
    expect(blocked).toEqual([]);
    evidence.messageAfterClosed = { status: 200, messages: 0, outcome: `${row!.state}:${row!.eligibility_code}`, tmsRequests: requests.length - getsBefore, allGet: requests.slice(getsBefore).every((q) => q.method === "GET") };
  });

  it("no request other than GET was attempted; evidence carries no key", () => {
    expect(blocked).toEqual([]);
    expect(requests.every((q) => q.method === "GET")).toBe(true);
    const byStatus: Record<string, number> = {};
    for (const q of requests) byStatus[`${q.method} ${q.path} ${q.status}`] = (byStatus[`${q.method} ${q.path} ${q.status}`] ?? 0) + 1;
    evidence.requests = { total: requests.length, nonGet: 0, blocked: blocked.length, byRouteStatus: byStatus };
    const out = JSON.stringify(evidence);
    expect(out).not.toContain(KEY);
    console.log(`STAGE3_LIVE_READONLY_EVIDENCE ${out}`);
  });
});
