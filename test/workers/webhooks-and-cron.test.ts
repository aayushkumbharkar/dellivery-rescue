/** Webhook receiver (untrusted payload -> TMS re-read -> dedupe) and the cron job. Synthetic data only. */
import { env, exports } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../src/domain/time/ist";
import { HttpTmsClient } from "../../src/tms/http-client";
import type { RateGate } from "../../src/tms/rate-gate";
import type { AppEnv } from "../../src/worker/env";
import { runScheduled } from "../../src/worker/jobs/scheduled";
import { extractAwb, webhookRoutes, webhookToken } from "../../src/worker/routes/webhooks";
import { FakeTmsHttp } from "../support/fake-tms-http";

const NOW = Date.parse("2026-12-24T09:00:00+05:30");
const uid = (p: string) => `${p}_${crypto.randomUUID().replaceAll("-", "")}`;
const openGate: RateGate = { acquire: async () => ({ waitMs: 0 }), pause: async () => undefined };
const SELF = () => (exports as unknown as { default: Fetcher }).default;

async function tenant(): Promise<string> {
  const id = uid("t");
  await env.DB.prepare("INSERT INTO tenants (id, kind, name, created_at) VALUES (?, 'production', 'T', ?)").bind(id, NOW).run();
  return id;
}

function appWith(tms: FakeTmsHttp) {
  const lookups: string[] = [];
  const client = new HttpTmsClient({ baseUrl: "https://tms.fake.invalid", apiKey: "sk_test_FAKE_wh", gate: openGate, fetch: tms.fetch, sleep: async () => undefined, readMaxAttempts: 1 });
  const app = new Hono<{ Bindings: AppEnv }>().route("/api/webhooks", webhookRoutes({ clientFor: async () => client }));
  return { app, lookups };
}

const post = (body: string) => ({ method: "POST", headers: { "content-type": "application/json" }, body });

async function url(t: string): Promise<string> {
  return `/api/webhooks/tms/${t}/${await webhookToken(env.WEBHOOK_SECRET!, t)}`;
}

async function events(t: string) {
  return (await env.DB.prepare("SELECT * FROM webhook_events WHERE tenant_id = ? ORDER BY id").bind(t).all<Record<string, unknown>>()).results;
}

describe("webhook receiver", () => {
  it("wrong token, unknown tenant or missing secret -> 404 with no processing", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(5);
    const { app } = appWith(tms);
    const body = JSON.stringify({ event: "ndr.created", awb: tms.open[0]!.awb });
    expect((await app.request(`/api/webhooks/tms/${t}/${"0".repeat(64)}`, post(body), env)).status).toBe(404);
    expect((await app.request(`/api/webhooks/tms/${t}/short`, post(body), env)).status).toBe(404);
    const ghost = "t_ghost";
    expect((await app.request(await url(ghost), post(body), env)).status).toBe(404);
    expect((await app.request(await url(t), post(body), { ...env, WEBHOOK_SECRET: undefined })).status).toBe(404);
    expect(tms.lookups).toHaveLength(0);
    expect(await events(t)).toHaveLength(0);
  });

  it("valid delivery: payload is not trusted, the NDR is re-read from the TMS and ingested once", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(5);
    const { app } = appWith(tms);
    // The payload lies about everything except the AWB; none of it is used.
    const body = JSON.stringify({ event: "ndr.created", data: { awb: tms.open[2]!.awb, customer: { name: "Mallory", phone: "+919000000000" }, reason_code: "FAKE" } });
    const res = await app.request(await url(t), post(body), env);
    expect(res.status).toBe(202);
    expect(tms.lookups).toEqual([tms.open[2]!.awb]);
    const ev = await events(t);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ outcome: "ingested", awb: tms.open[2]!.awb, body_bytes: body.length });
    expect(JSON.stringify(ev)).not.toContain("Mallory");
    const kase = await env.DB.prepare("SELECT reason_code, source FROM ndr_cases WHERE tenant_id = ?").bind(t).first<{ reason_code: string; source: string }>();
    expect(kase).toEqual({ reason_code: tms.open[2]!.reason_code, source: "webhook" });
  });

  it("duplicate delivery skips the re-read; a re-sent changed body re-reads but still yields one case", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(5);
    const { app } = appWith(tms);
    const body = JSON.stringify({ event: "ndr.created", awb: tms.open[0]!.awb });
    await app.request(await url(t), post(body), env);
    await app.request(await url(t), post(body), env);
    await app.request(await url(t), post(JSON.stringify({ event: "ndr.created", awb: tms.open[0]!.awb, retry: 2 })), env);
    expect(tms.lookups).toHaveLength(2);
    expect((await events(t)).map((e) => e.outcome)).toEqual(["ingested", "duplicate", "duplicate"]);
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM ndr_cases WHERE tenant_id = ?").bind(t).first<{ n: number }>();
    expect(n!.n).toBe(1);
  });

  it("out-of-order: a late 'created' event for an NDR now closed records the TMS truth (closed)", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(5);
    const { app } = appWith(tms);
    tms.close(tms.open[1]!.ndr_id);
    const awb = tms.closed[0]!.awb;
    await app.request(await url(t), post(JSON.stringify({ event: "ndr.created", awb })), env);
    const kase = await env.DB.prepare("SELECT tms_status FROM ndr_cases WHERE tenant_id = ?").bind(t).first<{ tms_status: string }>();
    expect(kase!.tms_status).toBe("closed");
  });

  it("garbage, no AWB, unknown AWB and oversized bodies are handled without leaking anything", async () => {
    const t = await tenant();
    const tms = new FakeTmsHttp(5);
    const { app } = appWith(tms);
    const u = await url(t);
    expect((await app.request(u, post("{not json"), env)).status).toBe(202);
    expect((await app.request(u, post(JSON.stringify({ hello: "world" })), env)).status).toBe(202);
    expect((await app.request(u, post(JSON.stringify({ awb: "'; DROP TABLE x;--" })), env)).status).toBe(202);
    expect((await app.request(u, post(JSON.stringify({ awb: "SYN99999999" })), env)).status).toBe(202);
    expect((await app.request(u, post("x".repeat(70_000)), env)).status).toBe(413);
    expect((await events(t)).map((e) => e.outcome)).toEqual(["invalid", "ignored", "ignored", "not_found"]);
    expect(tms.lookups).toEqual(["SYN99999999"]);
  });

  it("the route is mounted in the Worker (token-gated)", async () => {
    const res = await SELF().fetch(`http://x/api/webhooks/tms/t_x/${"0".repeat(64)}`, post("{}"));
    expect(res.status).toBe(404);
  });

  it("extractAwb accepts only AWB-shaped strings in known places", () => {
    expect(extractAwb({ awb: "DLVS1234" })).toBe("DLVS1234");
    expect(extractAwb({ data: { awb: "NDRS_12-3" } })).toBe("NDRS_12-3");
    expect(extractAwb({ awb: 12345678 })).toBeNull();
    expect(extractAwb({ awb: "a b c d" })).toBeNull();
    expect(extractAwb({ deep: { awb: "DLVS1234" } })).toBeNull();
    expect(extractAwb(null)).toBeNull();
  });
});

describe("scheduled job", () => {
  it("without a TMS key: skipped, no TMS traffic", async () => {
    const r = await runScheduled({ ...env, TMS_API_KEY: undefined } as AppEnv, new FakeClock(NOW));
    expect(r).toMatchObject({ tenant: null, skipped: "NO_TMS_KEY" });
  });

  it("with a key: creates the deployment tenant (key encrypted), polls both feeds through the key's DO gate", async () => {
    const key = `sk_test_FAKE_cron_${crypto.randomUUID()}`;
    const tms = new FakeTmsHttp(120, 30);
    const e = { ...env, TMS_API_KEY: key, TMS_TENANT_ID: "tnt_cron_deploy", TMS_BASE_URL: "https://tms.fake.invalid" } as AppEnv;
    const r = await runScheduled(e, new FakeClock(NOW), { fetch: tms.fetch, sleep: async () => undefined });
    // R4: the CONFIGURED tenant id, never one derived from the key.
    expect(r.tenant).toBe("tnt_cron_deploy");
    expect(r.reminders).toBe(0);
    expect(r.open).toBe("completed");
    expect(r.closed).toBe("completed");
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM ndr_cases WHERE tenant_id = ?").bind(r.tenant).first<{ n: number }>();
    expect(n!.n).toBe(150);
    const cred = await env.DB.prepare("SELECT key_ciphertext FROM tms_credentials WHERE tenant_id = ?").bind(r.tenant).first<{ key_ciphertext: string }>();
    expect(cred!.key_ciphertext).not.toContain(key);
    // Second run: same tenant, nothing due yet.
    const r2 = await runScheduled(e, new FakeClock(NOW + 60_000), { fetch: tms.fetch, sleep: async () => undefined });
    expect(r2).toMatchObject({ tenant: r.tenant, open: "not_due", closed: "not_due" });
  });

  it("R4: a key without TMS_TENANT_ID is skipped by NAME (no derived or fallback tenant, no TMS traffic)", async () => {
    let calls = 0;
    const fetchSpy = (async () => {
      calls++;
      return new Response("{}", { status: 500 });
    }) as typeof fetch;
    for (const t of [undefined, "", "bad id"]) {
      const r = await runScheduled({ ...env, TMS_API_KEY: `sk_test_FAKE_${crypto.randomUUID()}`, TMS_TENANT_ID: t } as AppEnv, new FakeClock(NOW), { fetch: fetchSpy });
      expect(r).toMatchObject({ tenant: null, skipped: "TENANT_CONFIG:TMS_TENANT_ID" });
    }
    expect(calls).toBe(0);
    const tnt = await env.DB.prepare("SELECT COUNT(*) AS n FROM tenants WHERE id LIKE 'tnt\\_%' ESCAPE '\\' AND length(id) = 28").first<{ n: number }>();
    expect(tnt!.n).toBe(0); // no fingerprint-derived tenant rows
  });

  it("R4: rotating TMS_API_KEY keeps the tenant; existing cases stay attached and the new key becomes active", async () => {
    const tenant = "tnt_cron_rotation";
    const oldKey = `sk_test_FAKE_old_${crypto.randomUUID()}`;
    const newKey = `sk_test_FAKE_new_${crypto.randomUUID()}`;
    const tms = new FakeTmsHttp(10, 0);
    const r1 = await runScheduled({ ...env, TMS_API_KEY: oldKey, TMS_TENANT_ID: tenant, TMS_BASE_URL: "https://tms.fake.invalid" } as AppEnv, new FakeClock(NOW), { fetch: tms.fetch, sleep: async () => undefined });
    expect(r1.tenant).toBe(tenant);
    const before = await env.DB.prepare("SELECT COUNT(*) AS n FROM ndr_cases WHERE tenant_id = ?").bind(tenant).first<{ n: number }>();
    expect(before!.n).toBe(10);
    const r2 = await runScheduled({ ...env, TMS_API_KEY: newKey, TMS_TENANT_ID: tenant, TMS_BASE_URL: "https://tms.fake.invalid" } as AppEnv, new FakeClock(NOW + 10 * 60_000), { fetch: tms.fetch, sleep: async () => undefined });
    expect(r2.tenant).toBe(tenant);
    const after = await env.DB.prepare("SELECT COUNT(*) AS n FROM ndr_cases WHERE tenant_id = ?").bind(tenant).first<{ n: number }>();
    expect(after!.n).toBe(10); // no orphaned or duplicated cases
    const creds = await env.DB.prepare("SELECT COUNT(*) AS n FROM tms_credentials WHERE tenant_id = ?").bind(tenant).first<{ n: number }>();
    expect(creds!.n).toBe(2);
    const { credentialStore } = await import("../../src/worker/tms/client-factory");
    expect(await credentialStore(env as AppEnv).getKey(tenant)).toBe(newKey);
    // Response bodies never expose the key fingerprint.
    expect(JSON.stringify(r2)).not.toMatch(/[0-9a-f]{64}/);
  });
});
