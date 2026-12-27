/**
 * M5.5: metrics from synthetic D1 fixtures against values computed by hand (see the comments).
 * T0 = Wed 2026-12-23 10:00 IST; the console is read on Sun 2026-12-27.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { encryptField } from "../../src/domain/privacy/crypto";
import { WED_10_IST as T0 } from "./support/eval-rig";
import { consoleRig } from "./support/console-rig";

const MIN = 60_000;
const at = (m: number) => T0 + m * MIN;
type Rig = Awaited<ReturnType<typeof consoleRig>>;

interface Fixture {
  brand?: "A" | "B";
  outbound?: number; // minutes after T0
  inbound?: boolean;
  status?: string;
  shipment?: string;
  verified?: { type: "reattempt" | "address_update" | "rto" | "opt_out"; at: number; date?: string }[];
  escalated?: string;
  suppressed?: boolean;
  costMicroUsd?: number;
}

async function seed(r: Rig, key: string, f: Fixture) {
  const t = r.tenant;
  const brand = `brd_${t}_${f.brand ?? "A"}`;
  const ship = `shp_${t}_${key}`;
  const kase = `case_${t}_${key}`;
  const conv = `cv_fixture_${t}_${key}`;
  const run = (sql: string, ...b: unknown[]) => env.DB.prepare(sql).bind(...b).run();
  await run("INSERT OR IGNORE INTO brands (id, tenant_id, name, created_at) VALUES (?, ?, ?, ?)", brand, t, `Brand ${f.brand ?? "A"}`, T0);
  await run("INSERT INTO shipments (id, tenant_id, brand_id, awb, status, last_read_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", ship, t, brand, `AWB${key}`, f.shipment ?? "NDR", at(2880), T0, T0);
  await run(
    `INSERT INTO ndr_cases (id, tenant_id, shipment_id, ndr_id, attempt_no, reason_code, attempted_at, source, content_hash, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 'CUSTOMER_NOT_REACHABLE', '2026-12-23T10:00:00+05:30', 'poll', ?, ?, ?, ?)`,
    kase, t, ship, `ndr_${key}`, "a".repeat(64), f.status ?? "open", T0, T0,
  );
  if (f.outbound !== undefined) {
    await run("INSERT INTO conversations (id, tenant_id, case_id, shipment_id, channel, state, language, created_at, updated_at) VALUES (?, ?, ?, ?, 'chat', 'awaiting_reply', 'en', ?, ?)", conv, t, kase, ship, T0, T0);
    const msg = (dir: string, sender: string, m: number, seq: number) =>
      run("INSERT INTO messages (id, tenant_id, conversation_id, direction, sender, body_ct, created_at, seq) VALUES (?, ?, ?, ?, ?, 'v1.x.y', ?, ?)", `msg_${conv}_${seq}`, t, conv, dir, sender, at(m), seq);
    await msg("outbound", "agent", f.outbound, 1);
    if (f.inbound) await msg("inbound", "customer", f.outbound + 1, 2);
    if (f.costMicroUsd) await run("INSERT INTO cost_events (tenant_id, conversation_id, kind, cost_micro_usd, at) VALUES (?, ?, 'llm', ?, ?)", t, conv, f.costMicroUsd, T0);
  }
  let n = 0;
  for (const v of f.verified ?? []) {
    const id = `act_${t}_${key}_${++n}`;
    const payload = await encryptField(env.DATA_ENCRYPTION_KEY!, JSON.stringify(v.date ? { date: v.date, slot: "evening" } : {}), `shipment_action:v1:${t}:${id}`);
    await run(
      `INSERT INTO shipment_actions (id, tenant_id, shipment_id, case_id, awb, action_type, action_version, idempotency_key, payload_hash, payload_ct, status, created_by, created_at, updated_at, verified_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, 'verified', 'agent', ?, ?, ?)`,
      id, t, ship, kase, `AWB${key}`, v.type, `dr1-${id}`, "b".repeat(64), payload, at(v.at), at(v.at), at(v.at),
    );
  }
  if (f.escalated) await run("INSERT INTO shipment_timeline (tenant_id, shipment_id, case_id, event_type, actor, detail_json, at) VALUES (?, ?, ?, 'escalated_to_ops', 'system', ?, ?)", t, ship, kase, JSON.stringify({ code: f.escalated }), at(240));
  if (f.suppressed) await run("INSERT INTO customer_opt_outs (id, tenant_id, brand_id, scope, shipment_id, source, created_at) VALUES (?, ?, ?, 'shipment', ?, 'stop_command', ?)", `opt_${t}_${key}`, t, brand, ship, at(80));
}

const COHORT: [string, Fixture][] = [
  ["c1", { outbound: 10, inbound: true, shipment: "DELIVERED", status: "resolved", costMicroUsd: 3000, verified: [{ type: "reattempt", at: 20, date: "2026-12-24" }] }],
  ["c2", { outbound: 30, inbound: true, shipment: "REATTEMPT_SCHEDULED", status: "resolved", costMicroUsd: 1000, verified: [{ type: "reattempt", at: 60, date: "2026-12-24" }] }],
  ["c3", { outbound: 20, inbound: true, status: "resolved", verified: [{ type: "address_update", at: 100 }] }],
  ["c4", { outbound: 40, inbound: true, shipment: "RTO_CONFIRMED", status: "resolved", verified: [{ type: "rto", at: 200 }] }],
  ["c5", { outbound: 50, status: "escalated", escalated: "NO_REPLY_AFTER_REMINDER" }],
  ["c6", { shipment: "RTO_CONFIRMED", status: "closed" }],
  ["c7", { outbound: 60, inbound: true, status: "closed", suppressed: true, verified: [{ type: "opt_out", at: 80 }] }],
  ["c8", { outbound: 10, inbound: true, shipment: "REATTEMPT_SCHEDULED", status: "resolved", verified: [{ type: "reattempt", at: 40, date: "2026-12-28" }] }],
  ["c9", { brand: "B" }],
];

describe("console metrics (M5.5)", () => {
  it("match the hand-computed values for the fixture cohort", async () => {
    const r = await consoleRig();
    for (const [k, f] of COHORT) await seed(r, k, f);
    r.clock.set(Date.parse("2026-12-27T12:00:00+05:30"));
    const op = await r.login("ops_lead");
    const res = await op.call("GET", `/metrics?brandId=brd_${r.tenant}_A&from=2026-12-23&to=2026-12-23`);
    expect(res.status).toBe(200);
    const m = res.body.metrics;
    expect(m.cases).toBe(8); //                       c1..c8
    expect(m.contactAttempted).toBe(7); //            all but c6
    expect(m.contactConfirmed).toBe(6); //            c1 c2 c3 c4 c7 c8 replied
    expect(m.engaged).toBe(6);
    expect(m.resolved).toBe(6); //                    c1 c2 c3 c4 c7 c8
    expect(m.reattemptScheduled).toBe(4); //          c1 c2 c3 c8
    expect(m.rescued).toMatchObject({ value: 1, status: "partial_coverage" }); // c1 only; a booking alone is not a rescue
    expect(m.rescueRate).toBe(1 / 8);
    expect(m.reattemptSuccess).toEqual({ rescued: 1, due: 2, rate: 0.5 }); // due: c1 c2 (date passed); c8 future, c3 undated
    expect(m.rto).toEqual({ verifiedByUs: 1, reportedByTms: 1, shareOfCases: 0.25 }); // c4; c6
    expect(m.optOuts).toEqual({ suppressed: 1, tmsVerified: 1 });
    expect(m.escalations).toEqual({ cases: 1, byTrigger: { NO_REPLY_AFTER_REMINDER: 1 } });
    // first contact minutes [10,10,20,30,40,50,60]: median 30, p90 = 7th of 7 = 60
    expect(m.timeToFirstContactMs).toEqual({ count: 7, median: 30 * MIN, p90: 60 * MIN });
    // resolution minutes [20,40,60,80,100,200]: median (60+80)/2 = 70, p90 = 6th of 6 = 200
    expect(m.resolutionTimeMs).toEqual({ count: 6, median: 70 * MIN, p90: 200 * MIN });
    expect(m.cost).toEqual({ totalMicroUsd: 4000, perUnitMicroUsd: 4000, unit: "rescued_shipment" });

    const all = (await op.call("GET", "/metrics")).body.metrics;
    expect(all.cases).toBe(9);
    const b = (await op.call("GET", `/metrics?brandId=brd_${r.tenant}_B`)).body.metrics;
    expect([b.cases, b.contactAttempted, b.cost]).toEqual([1, 0, null]);
  });

  it("with no delivered status ever seen, rescue is unavailable rather than zero", async () => {
    const r = await consoleRig();
    await seed(r, "only", { outbound: 10, inbound: true, shipment: "REATTEMPT_SCHEDULED", status: "resolved", verified: [{ type: "reattempt", at: 20, date: "2026-12-24" }] });
    const m = (await r.operator.call("GET", "/metrics")).body.metrics;
    expect(m.rescued).toMatchObject({ value: null, status: "unavailable" });
    expect(m.rescueRate).toBeNull();
    expect(m.reattemptSuccess.rate).toBeNull();
    expect(m.cost).toBeNull();
  });
});
