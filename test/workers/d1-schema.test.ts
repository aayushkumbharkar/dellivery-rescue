/**
 * D1 migration + constraint tests, run against real local D1 (workerd/miniflare).
 * Every invariant here is ALSO enforced in application code; the schema is the
 * last line of defence if application code is wrong.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const DB = () => env.DB;
const uid = (p: string) => `${p}_${crypto.randomUUID().replaceAll("-", "")}`;
const NOW = 1_766_480_000_000;
const HEX64 = (c: string) => c.repeat(64);
const CT = "v1.aXY=.Y3Q=";

async function run(sql: string, ...args: unknown[]) {
  return DB().prepare(sql).bind(...args).run();
}

interface World {
  tenant: string;
  brand: string;
  shipment: string;
  kase: string;
}

async function world(kind: "production" | "evaluator" = "production"): Promise<World> {
  const tenant = uid("t");
  const brand = uid("b");
  const shipment = uid("s");
  const kase = uid("c");
  await run("INSERT INTO tenants (id, kind, name, created_at) VALUES (?, ?, ?, ?)", tenant, kind, "T", NOW);
  await run("INSERT INTO brands (id, tenant_id, name, created_at) VALUES (?, ?, ?, ?)", brand, tenant, "Brand", NOW);
  await run(
    "INSERT INTO shipments (id, tenant_id, brand_id, awb, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'NDR', ?, ?)",
    shipment, tenant, brand, uid("AWB"), NOW, NOW,
  );
  await run(
    `INSERT INTO ndr_cases (id, tenant_id, shipment_id, ndr_id, attempt_no, reason_code, attempted_at, source, content_hash, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 'CUSTOMER_NOT_REACHABLE', '2026-12-23T10:00:00+05:30', 'poll', ?, 'open', ?, ?)`,
    kase, tenant, shipment, uid("NDR"), HEX64("c"), NOW, NOW,
  );
  return { tenant, brand, shipment, kase };
}

let keyN = 0;
async function action(w: World, type: string, status: string, version = 1, o: { key?: string; hash?: string; by?: string } = {}) {
  const id = uid("act");
  await run(
    `INSERT INTO shipment_actions (id, tenant_id, shipment_id, case_id, awb, action_type, action_version, idempotency_key, payload_hash,
       status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'AWB', ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, w.tenant, w.shipment, w.kase, type, version, o.key ?? `dr1-${++keyN}-${uid("k")}`, o.hash ?? HEX64("a"), status, o.by ?? "agent", NOW, NOW,
  );
  return id;
}

describe("initial migration", () => {
  it("creates every required table", async () => {
    const { results } = await DB().prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{ name: string }>();
    const names = new Set(results.map((r) => r.name));
    for (const t of [
      "tenants", "brands", "brand_configs", "users", "customers", "customer_identifiers", "shipments", "ndr_cases",
      "conversations", "messages", "shipment_actions", "shipment_timeline", "customer_opt_outs", "reminder_jobs",
      "tms_credentials", "polling_checkpoints", "cost_events", "audit_events", "webhook_events",
    ]) expect(names, t).toContain(t);
  });
  it("has an index on AWB", async () => {
    const r = await DB().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'shipments_awb'").first();
    expect(r).not.toBeNull();
  });
});

describe("idempotency binding", () => {
  it("an idempotency key is unique per tenant", async () => {
    const w = await world();
    await action(w, "address_update", "verified", 1, { key: "dr1-fixed" });
    await expect(action(w, "address_update", "verified", 2, { key: "dr1-fixed" })).rejects.toThrow(/UNIQUE/);
  });
  it("key -> payload hash binding is immutable", async () => {
    const w = await world();
    const id = await action(w, "reattempt", "pending");
    await expect(run("UPDATE shipment_actions SET payload_hash = ? WHERE id = ?", HEX64("b"), id)).rejects.toThrow(/IDEMPOTENCY_BINDING_IMMUTABLE/);
    await expect(run("UPDATE shipment_actions SET idempotency_key = 'dr1-other' WHERE id = ?", id)).rejects.toThrow(/IDEMPOTENCY_BINDING_IMMUTABLE/);
    await run("UPDATE shipment_actions SET status = 'in_flight', attempts = 1 WHERE id = ?", id); // status may progress
  });
  it("rejects malformed keys and hashes", async () => {
    const w = await world();
    await expect(action(w, "rto", "pending", 1, { key: "raw-key" })).rejects.toThrow(/CHECK/);
    await expect(action(w, "rto", "pending", 1, { hash: "abc" })).rejects.toThrow(/CHECK/);
  });
});

describe("shipment write invariants", () => {
  it("at most one active/verified reattempt per shipment (new-key duplicate refused)", async () => {
    const w = await world();
    await action(w, "reattempt", "verified", 1);
    await expect(action(w, "reattempt", "pending", 2)).rejects.toThrow(/UNIQUE/);
  });
  it("a failed reattempt does not block a new one", async () => {
    const w = await world();
    await action(w, "reattempt", "failed", 1);
    await action(w, "reattempt", "pending", 2);
  });
  it("one unresolved action per shipment, but opt-out is never queued", async () => {
    const w = await world();
    await action(w, "address_update", "in_flight", 1);
    await expect(action(w, "payment_mode", "pending", 1)).rejects.toThrow(/UNIQUE/);
    await action(w, "opt_out", "pending", 1);
  });
  it("no recovery action of any type after a verified RTO (operators included)", async () => {
    const w = await world();
    await action(w, "rto", "verified", 1);
    for (const t of ["reattempt", "address_update", "payment_mode", "rto"]) {
      await expect(action(w, t, "pending", 9), t).rejects.toThrow(/RTO_TERMINAL/);
      await expect(action(w, t, "pending", 9, { by: "operator" }), `${t} operator`).rejects.toThrow(/RTO_TERMINAL/);
    }
  });
  it("Stage 2: an opt-out can still be recorded after a verified RTO", async () => {
    const w = await world();
    await action(w, "rto", "verified", 1);
    await action(w, "opt_out", "pending", 1);
  });
  it("shipments.rto_verified_at cannot be cleared, and blocks new actions", async () => {
    const w = await world();
    await run("UPDATE shipments SET rto_verified_at = ? WHERE id = ?", NOW, w.shipment);
    await expect(run("UPDATE shipments SET rto_verified_at = NULL WHERE id = ?", w.shipment)).rejects.toThrow(/RTO_TERMINAL/);
    await expect(action(w, "reattempt", "pending")).rejects.toThrow(/RTO_TERMINAL/);
  });
  it("no customer/system recovery write after a verified opt-out", async () => {
    const w = await world();
    await action(w, "opt_out", "verified", 1);
    for (const t of ["reattempt", "address_update", "payment_mode", "rto"]) {
      await expect(action(w, t, "pending", 1), t).rejects.toThrow(/OPTED_OUT/);
      await expect(action(w, t, "pending", 1, { by: "system" }), `${t} system`).rejects.toThrow(/OPTED_OUT/);
    }
  });
  it("owner policy 1: an operator action is refused after opt-out too", async () => {
    const w = await world();
    await action(w, "opt_out", "verified", 1);
    await expect(action(w, "rto", "pending", 1, { by: "operator" })).rejects.toThrow(/OPTED_OUT/);
  });
  it("Stage 2: opt-out does not block completing an already-running action, or status sync", async () => {
    const w = await world();
    const running = await action(w, "address_update", "in_flight", 1);
    await action(w, "opt_out", "verified", 1);
    await run("UPDATE shipment_actions SET status = 'verified', verified_at = ? WHERE id = ?", NOW, running);
    await run("UPDATE shipments SET status = 'DELIVERED', opted_out = 1, updated_at = ? WHERE id = ?", NOW, w.shipment);
    await run("UPDATE ndr_cases SET tms_status = 'closed', tms_status_observed_at = ? WHERE id = ?", NOW, w.kase);
  });
  it("Stage 2: a second opt-out action for the same shipment is refused", async () => {
    const w = await world();
    await action(w, "opt_out", "verified", 1);
    await expect(action(w, "opt_out", "pending", 2)).rejects.toThrow(/UNIQUE/);
  });
  it("Stage 2: a consumed verified reattempt releases the active-booking slot but stays verified", async () => {
    const w = await world();
    const first = await action(w, "reattempt", "verified", 1);
    await expect(action(w, "reattempt", "pending", 2)).rejects.toThrow(/UNIQUE/);
    await run("UPDATE shipment_actions SET consumed_at = ? WHERE id = ?", NOW, first);
    await action(w, "reattempt", "pending", 2);
    const row = await DB().prepare("SELECT status FROM shipment_actions WHERE id = ?").bind(first).first<{ status: string }>();
    expect(row?.status).toBe("verified");
    await expect(run("UPDATE shipment_actions SET consumed_at = NULL WHERE id = ?", first)).rejects.toThrow(/CONSUMED_IMMUTABLE/);
  });
  it("Stage 2: a reattempt-scheduled shipment can progress to a later status", async () => {
    const w = await world();
    await run("UPDATE shipments SET status = 'REATTEMPT_SCHEDULED' WHERE id = ?", w.shipment);
    await run("UPDATE shipments SET status = 'DELIVERED' WHERE id = ?", w.shipment);
  });
  it("Stage 2: action metadata columns are JSON-checked", async () => {
    const w = await world();
    const id = await action(w, "address_update", "pending");
    await expect(run("UPDATE shipment_actions SET attempts_json = 'nope' WHERE id = ?", id)).rejects.toThrow(/CHECK/);
    await run("UPDATE shipment_actions SET attempts_json = ?, verification_json = ?, lease_until = ? WHERE id = ?", '[{"n":1}]', '{"checked":["status"]}', NOW, id);
  });
  it("final statuses are final", async () => {
    const w = await world();
    const id = await action(w, "address_update", "verified");
    await expect(run("UPDATE shipment_actions SET status = 'pending' WHERE id = ?", id)).rejects.toThrow(/ACTION_STATUS_FINAL/);
  });
});

describe("append-only timeline and audit", () => {
  it("timeline rows cannot be updated or deleted", async () => {
    const w = await world();
    const r = await run(
      "INSERT INTO shipment_timeline (tenant_id, shipment_id, case_id, event_type, actor, detail_json, at) VALUES (?, ?, ?, 'ndr_ingested', 'system', '{}', ?)",
      w.tenant, w.shipment, w.kase, NOW,
    );
    const id = r.meta.last_row_id;
    await expect(run("UPDATE shipment_timeline SET actor = 'operator' WHERE id = ?", id)).rejects.toThrow(/APPEND_ONLY/);
    await expect(run("DELETE FROM shipment_timeline WHERE id = ?", id)).rejects.toThrow(/APPEND_ONLY/);
  });
  it("audit rows cannot be updated or deleted", async () => {
    const w = await world();
    const r = await run("INSERT INTO audit_events (tenant_id, actor_type, action, at) VALUES (?, 'system', 'test', ?)", w.tenant, NOW);
    await expect(run("UPDATE audit_events SET action = 'x' WHERE id = ?", r.meta.last_row_id)).rejects.toThrow(/APPEND_ONLY/);
    await expect(run("DELETE FROM audit_events WHERE id = ?", r.meta.last_row_id)).rejects.toThrow(/APPEND_ONLY/);
  });
  it("timeline event types are a closed set", async () => {
    const w = await world();
    await expect(
      run("INSERT INTO shipment_timeline (tenant_id, shipment_id, event_type, actor, at) VALUES (?, ?, 'raw_message', 'system', ?)", w.tenant, w.shipment, NOW),
    ).rejects.toThrow(/CHECK/);
  });
});

describe("opt-out scope (D-2)", () => {
  const optOut = (w: World, scope: string, contact: string | null, shipment: string | null) =>
    run(
      "INSERT INTO customer_opt_outs (id, tenant_id, brand_id, scope, contact_hmac, shipment_id, source, created_at) VALUES (?, ?, ?, ?, ?, ?, 'stop_command', ?)",
      uid("oo"), w.tenant, w.brand, scope, contact, shipment, NOW,
    );
  it("production: a shipment-scoped opt-out only when no contact is known, once per shipment (0006)", async () => {
    const w = await world("production");
    await expect(optOut(w, "shipment", HEX64("d"), w.shipment)).rejects.toThrow(/SHIPMENT_SCOPE_NEEDS_NO_CONTACT/);
    await optOut(w, "shipment", null, w.shipment);
    await expect(optOut(w, "shipment", null, w.shipment)).rejects.toThrow(/UNIQUE/);
    await expect(optOut(w, "shipment", null, null)).rejects.toThrow(/CHECK/);
  });
  it("0006: contact preferences follow the same scope rule; a hold and a no-call wish may have no known end", async () => {
    const w = await world("production");
    const pref = (scope: string, contact: string | null, shipment: string | null, kind: string, until: number | null) =>
      run("INSERT INTO contact_preferences (id, tenant_id, brand_id, scope, contact_hmac, shipment_id, kind, until_at, set_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", uid("cp"), w.tenant, w.brand, scope, contact, shipment, kind, until, NOW);
    await expect(pref("shipment", HEX64("e"), w.shipment, "hold", NOW + 1)).rejects.toThrow(/SHIPMENT_SCOPE_NEEDS_NO_CONTACT/);
    await expect(pref("contact", null, null, "hold", null)).rejects.toThrow(/CHECK/);
    await expect(pref("contact", HEX64("e"), null, "forever", null)).rejects.toThrow(/CHECK/);
    // Owner decision 6: a hold whose end is not known is stored without one, so that it never lapses by itself.
    await pref("contact", HEX64("e"), null, "hold", null);
    await pref("shipment", null, w.shipment, "hold", NOW + 1);
    await pref("contact", HEX64("e"), null, "no_call", null);
    await pref("contact", HEX64("f"), null, "no_call", NOW + 1);
    await expect(pref("contact", HEX64("f"), null, "no_call", NOW + 2)).rejects.toThrow(/UNIQUE/);
  });
  it("0006 on existing rows: opt-outs from before are marked confirmed, so nobody is told twice", async () => {
    const m = (env as unknown as { TEST_MIGRATIONS: { name: string; queries: string[] }[] }).TEST_MIGRATIONS.find((x) => x.name.startsWith("0006"))!;
    const backfill = m.queries.find((q) => /UPDATE customer_opt_outs SET confirmed_at/.test(q))!;
    const w = await world();
    await optOut(w, "contact", HEX64("9"), null);
    const at = () => env.DB.prepare("SELECT confirmed_at AS c FROM customer_opt_outs WHERE tenant_id = ?").bind(w.tenant).first<{ c: number | null }>();
    expect((await at())!.c).toBeNull();
    await env.DB.prepare(backfill.slice(backfill.indexOf("UPDATE"))).run();
    expect((await at())!.c).toBe(NOW);
  });
  it("evaluator tenants can, once per shipment", async () => {
    const w = await world("evaluator");
    await optOut(w, "shipment", null, w.shipment);
    await expect(optOut(w, "shipment", null, w.shipment)).rejects.toThrow(/UNIQUE/);
  });
  it("contact scope is unique per tenant + brand + HMAC and requires an HMAC", async () => {
    const w = await world();
    await optOut(w, "contact", HEX64("d"), null);
    await expect(optOut(w, "contact", HEX64("d"), null)).rejects.toThrow(/UNIQUE/);
    await expect(optOut(w, "contact", null, null)).rejects.toThrow(/CHECK/);
    await expect(optOut(w, "contact", "9000012345", null)).rejects.toThrow(/CHECK/); // a plaintext phone is not an HMAC
  });
});

describe("conversations, messages, reminders", () => {
  const conv = (w: World, state = "awaiting_reply", id = uid("conv_0123456789abcdef")) =>
    run(
      "INSERT INTO conversations (id, tenant_id, case_id, shipment_id, channel, state, language, created_at, updated_at) VALUES (?, ?, ?, ?, 'chat', ?, 'en', ?, ?)",
      id, w.tenant, w.kase, w.shipment, state, NOW, NOW,
    ).then(() => id);

  it("one active conversation per case; closed ones do not count", async () => {
    const w = await world();
    await conv(w, "verified_closed");
    await conv(w);
    await expect(conv(w)).rejects.toThrow(/UNIQUE/);
  });
  it("short (guessable) conversation ids are refused", async () => {
    const w = await world();
    await expect(conv(w, "awaiting_reply", "c1")).rejects.toThrow(/CHECK/);
  });
  it("at most one reminder per conversation", async () => {
    const w = await world();
    const c = await conv(w);
    await expect(run("UPDATE conversations SET reminder_count = 2 WHERE id = ?", c)).rejects.toThrow(/CHECK/);
    const job = (kind: string) =>
      run(
        "INSERT INTO reminder_jobs (id, tenant_id, conversation_id, kind, due_at, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'scheduled', ?, ?)",
        uid("rj"), w.tenant, c, kind, NOW, NOW, NOW,
      );
    await job("reminder");
    await job("escalation");
    await expect(job("reminder")).rejects.toThrow(/UNIQUE/);
  });
  it("message bodies must be ciphertext and are immutable; duplicate client ids are refused", async () => {
    const w = await world();
    const c = await conv(w);
    const msg = (body: string, clientId: string | null) =>
      run(
        "INSERT INTO messages (id, tenant_id, conversation_id, direction, sender, body_ct, client_message_id, created_at) VALUES (?, ?, ?, 'inbound', 'customer', ?, ?, ?)",
        uid("m"), w.tenant, c, body, clientId, NOW,
      );
    await expect(msg("Flat 707, Sentinel Towers", null)).rejects.toThrow(/CHECK/);
    await msg(CT, "client-1");
    await expect(msg(CT, "client-1")).rejects.toThrow(/UNIQUE/);
    await expect(run("UPDATE messages SET masked_body = 'x' WHERE conversation_id = ?", c)).rejects.toThrow(/MESSAGES_IMMUTABLE/);
  });
  it("TMS credentials are stored only as ciphertext + 64-hex fingerprint", async () => {
    const w = await world();
    const cred = (ct: string, fp: string) =>
      run("INSERT INTO tms_credentials (id, tenant_id, key_fingerprint, key_ciphertext, created_at) VALUES (?, ?, ?, ?, ?)", uid("cr"), w.tenant, fp, ct, NOW);
    await expect(cred("sk_live_plaintext", HEX64("e"))).rejects.toThrow(/CHECK/);
    await cred(CT, HEX64("e"));
    await expect(cred(CT, HEX64("e"))).rejects.toThrow(/UNIQUE/);
  });
  it("NDR events are deduplicated by ndr_id", async () => {
    const w = await world();
    const ndr = (await DB().prepare("SELECT ndr_id FROM ndr_cases WHERE id = ?").bind(w.kase).first<{ ndr_id: string }>())!.ndr_id;
    await expect(
      run(
        `INSERT INTO ndr_cases (id, tenant_id, shipment_id, ndr_id, attempt_no, reason_code, attempted_at, source, content_hash, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 2, 'ADDRESS_ISSUE', 'x', 'webhook', ?, 'open', ?, ?)`,
        uid("c"), w.tenant, w.shipment, ndr, HEX64("c"), NOW, NOW,
      ),
    ).rejects.toThrow(/UNIQUE/);
  });
});

describe("tenant isolation", () => {
  it("the same AWB may exist in two tenants, but only once per tenant", async () => {
    const a = await world();
    const b = await world();
    const ins = (w: World, awb: string) =>
      run("INSERT INTO shipments (id, tenant_id, brand_id, awb, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'NDR', ?, ?)", uid("s"), w.tenant, w.brand, awb, NOW, NOW);
    await ins(a, "AWB-SHARED");
    await ins(b, "AWB-SHARED");
    await expect(ins(a, "AWB-SHARED")).rejects.toThrow(/UNIQUE/);
  });
  it("rows cannot reference another tenant's brand, shipment or case", async () => {
    const a = await world();
    const b = await world();
    await expect(
      run("INSERT INTO shipments (id, tenant_id, brand_id, awb, status, created_at, updated_at) VALUES (?, ?, ?, 'X', 'NDR', ?, ?)", uid("s"), b.tenant, a.brand, NOW, NOW),
    ).rejects.toThrow(/FOREIGN KEY/);
    await expect(action({ ...b, shipment: a.shipment, kase: b.kase }, "reattempt", "pending")).rejects.toThrow(/FOREIGN KEY/);
    await expect(
      run(
        "INSERT INTO conversations (id, tenant_id, case_id, shipment_id, channel, state, language, created_at, updated_at) VALUES (?, ?, ?, ?, 'chat', 'opened', 'en', ?, ?)",
        uid("conv_0123456789abcdef"), b.tenant, a.kase, b.shipment, NOW, NOW,
      ),
    ).rejects.toThrow(/FOREIGN KEY/);
  });
});

describe("Stage 3 (migration 0003): cases, eligibility, conversations", () => {
  let attempt = 10;
  const caseRow = (w: World, reason: string, eligibility: string, raw: string | null = null) =>
    run(
      `INSERT INTO ndr_cases (id, tenant_id, shipment_id, ndr_id, attempt_no, reason_code, reason_code_raw, attempted_at, source, content_hash, status, eligibility, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, '2026-12-23T10:00:00+05:30', 'eval', ?, 'needs_ops_review', ?, ?, ?)`,
      uid("c"), w.tenant, w.shipment, uid("NDR"), ++attempt, reason, raw, HEX64("d"), eligibility, NOW, NOW,
    );
  const conv = (w: World, state: string, id = uid("conv_0123456789abcdef")) =>
    run(
      "INSERT INTO conversations (id, tenant_id, case_id, shipment_id, channel, state, language, created_at, updated_at) VALUES (?, ?, ?, ?, 'eval', ?, 'en', ?, ?)",
      id, w.tenant, w.kase, w.shipment, state, NOW, NOW,
    ).then(() => id);

  it("R2: an UNKNOWN reason code must be quarantined for Ops, and its raw code is bounded", async () => {
    const w = await world("evaluator");
    await caseRow(w, "UNKNOWN", "needs_ops_review", "SOMETHING_NEW");
    await expect(caseRow(w, "UNKNOWN", "eligible", "SOMETHING_NEW")).rejects.toThrow(/CHECK/);
    await expect(caseRow(w, "UNKNOWN", "needs_ops_review", "X".repeat(65))).rejects.toThrow(/CHECK/);
    await expect(caseRow(w, "NOT_A_CODE", "needs_ops_review")).rejects.toThrow(/CHECK/);
  });

  it("eligibility values are a closed set", async () => {
    const w = await world("evaluator");
    await expect(caseRow(w, "ADDRESS_ISSUE", "maybe")).rejects.toThrow(/CHECK/);
  });

  it("non-outbound conversations (ineligible / needs_ops_review) do not block a later active one", async () => {
    const w = await world("evaluator");
    await conv(w, "ineligible");
    await conv(w, "needs_ops_review");
    await conv(w, "awaiting_reply");
    await expect(conv(w, "opened")).rejects.toThrow(/UNIQUE/);
    await expect(conv(w, "bogus_state")).rejects.toThrow(/CHECK/);
  });

  it("conversation status columns are closed sets; protected columns are ciphertext; contact identity is a 64-hex HMAC", async () => {
    const w = await world("evaluator");
    const c = await conv(w, "verified_closed");
    await expect(run("UPDATE conversations SET reminder_status = 'maybe' WHERE id = ?", c)).rejects.toThrow(/CHECK/);
    await expect(run("UPDATE conversations SET confirmation_status = 'perhaps' WHERE id = ?", c)).rejects.toThrow(/CHECK/);
    await expect(run("UPDATE conversations SET customer_ct = 'Zorawar Sentinelkumar' WHERE id = ?", c)).rejects.toThrow(/CHECK/);
    await expect(run("UPDATE conversations SET contact_hmac = '9000012345' WHERE id = ?", c)).rejects.toThrow(/CHECK/);
    await run("UPDATE conversations SET customer_ct = ?, contact_hmac = ?, reminder_status = 'sent', confirmation_status = 'confirmed' WHERE id = ?", CT, HEX64("a"), c);
  });

  it("message sequence numbers are unique per conversation", async () => {
    const w = await world("evaluator");
    const c = await conv(w, "awaiting_reply");
    const msg = (seq: number) =>
      run(
        "INSERT INTO messages (id, tenant_id, conversation_id, direction, sender, body_ct, created_at, seq) VALUES (?, ?, ?, 'inbound', 'customer', ?, ?, ?)",
        uid("m"), w.tenant, c, CT, NOW, seq,
      );
    await msg(1);
    await msg(2);
    await expect(msg(2)).rejects.toThrow(/UNIQUE/);
  });

  it("a conversation's credential must belong to the same tenant", async () => {
    const a = await world("evaluator");
    const b = await world("evaluator");
    const credB = uid("cr");
    await run("INSERT INTO tms_credentials (id, tenant_id, key_fingerprint, key_ciphertext, created_at) VALUES (?, ?, ?, ?, ?)", credB, b.tenant, HEX64("b"), CT, NOW);
    const c = await conv(a, "awaiting_reply");
    await expect(run("UPDATE conversations SET credential_id = ? WHERE id = ?", credB, c)).rejects.toThrow(/FOREIGN KEY/);
  });
});
