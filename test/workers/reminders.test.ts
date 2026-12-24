/**
 * Durable no-reply reminder (kickoff: "One reminder. Then it comes to my team.").
 * Fake business clock; D1 reminder_jobs is the source of truth, the actor is the
 * mechanism. Proves: per-brand delay, exactly one reminder, escalation to Ops after it,
 * cancellation by customer message / STOP / takeover, fire-time suppression and
 * R1 re-check (closed case), duplicate firings, the DO alarm path and cron recovery.
 */
import { runDurableObjectAlarm } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { D1SuppressionStore } from "../../src/worker/db/d1-suppression-store";
import { putBrandConfig } from "../../src/worker/db/brand-config-repo";
import { actorFor, fireTimer, takeoverConversation } from "../../src/worker/conversations/service";
import { brandIdFor, shipmentIdFor } from "../../src/worker/ingest/ndr-ingestor";
import { sweepDueReminders } from "../../src/worker/jobs/scheduled";
import { ensureTenant } from "../../src/worker/tms/client-factory";
import { rig, WED_10_IST } from "./support/eval-rig";

const MIN = 60_000;

async function opened(r: ReturnType<typeof rig>, over: Parameters<ReturnType<typeof rig>["ndr"]>[0] = {}) {
  const n = r.api.addNdr(r.ndr(over));
  const s = await r.start(n.awb);
  expect(s.status).toBe(200);
  expect(s.body.messages).toHaveLength(1);
  return { n, id: s.body.conversation_id };
}

const jobs = async (tenant: string, id: string) =>
  (await env.DB.prepare("SELECT kind, status, due_at FROM reminder_jobs WHERE tenant_id = ? AND conversation_id = ? ORDER BY kind DESC").bind(tenant, id).all<{ kind: string; status: string; due_at: number }>()).results;
const outbound = async (tenant: string, id: string) =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM messages WHERE tenant_id = ? AND conversation_id = ? AND direction = 'outbound'").bind(tenant, id).first<{ n: number }>())!.n;
const conv = (tenant: string, id: string) =>
  env.DB.prepare("SELECT state, reminder_status, reminder_count FROM conversations WHERE tenant_id = ? AND id = ?").bind(tenant, id).first<Record<string, unknown>>();
const events = async (tenant: string, id: string) =>
  (await env.DB.prepare("SELECT event_type FROM shipment_timeline WHERE tenant_id = ? AND conversation_id = ? ORDER BY id").bind(tenant, id).all<{ event_type: string }>()).results.map((e) => e.event_type);

describe("reminder lifecycle (fake clock)", () => {
  it("one reminder at the brand delay, escalation to Ops after it, nothing more; duplicates are no-ops", async () => {
    const r = rig();
    const { id } = await opened(r);
    expect(await jobs(r.tenant, id)).toEqual([{ kind: "reminder", status: "scheduled", due_at: WED_10_IST + 120 * MIN }]);
    expect((await actorFor(r.e, id).timerState())).toMatchObject({ kind: "reminder", dueAt: WED_10_IST + 120 * MIN });

    r.clock.set(WED_10_IST + 119 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toEqual({ kind: "wait", dueAt: WED_10_IST + 120 * MIN, timerKind: "reminder" });
    expect(await outbound(r.tenant, id)).toBe(1);

    r.clock.set(WED_10_IST + 120 * MIN);
    const sent = await fireTimer(r.e, r.deps, r.tenant, id);
    expect(sent).toEqual({ kind: "wait", dueAt: WED_10_IST + 240 * MIN, timerKind: "escalation" });
    expect(await outbound(r.tenant, id)).toBe(2);
    expect(await conv(r.tenant, id)).toMatchObject({ reminder_status: "sent", reminder_count: 1, state: "awaiting_reply" });

    // Duplicate firing (alarm retry, sweep, second worker): never a second reminder.
    for (let i = 0; i < 3; i++) await fireTimer(r.e, r.deps, r.tenant, id);
    await Promise.all([fireTimer(r.e, r.deps, r.tenant, id), fireTimer(r.e, r.deps, r.tenant, id)]);
    expect(await outbound(r.tenant, id)).toBe(2);

    r.clock.set(WED_10_IST + 240 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toEqual({ kind: "done", result: "ESCALATED" });
    expect(await conv(r.tenant, id)).toMatchObject({ state: "escalated", reminder_status: "escalated" });
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toMatchObject({ kind: "done" });
    expect(await outbound(r.tenant, id)).toBe(2);
    const ev = await events(r.tenant, id);
    expect(ev.filter((e) => e === "reminder_sent")).toHaveLength(1);
    expect(ev.filter((e) => e === "escalated_to_ops")).toHaveLength(1);
    expect(await jobs(r.tenant, id)).toEqual([
      { kind: "reminder", status: "sent", due_at: WED_10_IST + 120 * MIN },
      { kind: "escalation", status: "escalated", due_at: WED_10_IST + 240 * MIN },
    ]);
    // The reminder is persisted in the conversation and is NOT reported as delivered over any channel.
    const det = await env.DB.prepare("SELECT detail_json FROM shipment_timeline WHERE tenant_id = ? AND conversation_id = ? AND event_type = 'reminder_sent'").bind(r.tenant, id).first<{ detail_json: string }>();
    expect(det!.detail_json).toContain("web_chat_persisted");
    expect(det!.detail_json).not.toMatch(/whatsapp|sms|delivered/i);
    // After escalation the customer can still reply; the agent hands off politely.
    expect((await r.say(id, "hello?")).status).toBe(200);
  });

  it("the delay is configurable per brand", async () => {
    const r = rig();
    const brand = `DelayBrand${crypto.randomUUID().slice(0, 8)}`;
    await ensureTenant(env.DB, r.tenant, "evaluator", "Evaluator", WED_10_IST, "EVAL_TENANT_ID");
    const brandId = await brandIdFor(r.tenant, brand);
    await env.DB.prepare("INSERT INTO brands (id, tenant_id, name, created_at) VALUES (?, ?, ?, ?)").bind(brandId, r.tenant, brand, WED_10_IST).run();
    await putBrandConfig(env.DB, r.tenant, brandId, { reminderDelayMinutes: 30, escalateAfterReminderMinutes: 15 }, WED_10_IST);
    const { id } = await opened(r, { brand });
    expect((await jobs(r.tenant, id))[0]!.due_at).toBe(WED_10_IST + 30 * MIN);
    r.clock.set(WED_10_IST + 30 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toEqual({ kind: "wait", dueAt: WED_10_IST + 45 * MIN, timerKind: "escalation" });
  });

  it("a customer message cancels the reminder", async () => {
    const r = rig();
    const { id } = await opened(r);
    await r.say(id, "tomorrow evening please");
    expect(await jobs(r.tenant, id)).toMatchObject([{ kind: "reminder", status: "cancelled" }]);
    expect(await actorFor(r.e, id).timerState()).toBeNull();
    r.clock.set(WED_10_IST + 300 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toMatchObject({ kind: "done" });
    expect(await outbound(r.tenant, id)).toBe(2); // opener + readback, no reminder
  });

  it("STOP cancels the reminder", async () => {
    const r = rig();
    const { id } = await opened(r);
    await r.say(id, "STOP");
    r.clock.set(WED_10_IST + 300 * MIN);
    await fireTimer(r.e, r.deps, r.tenant, id);
    expect(await events(r.tenant, id)).not.toContain("reminder_sent");
    expect((await conv(r.tenant, id))!.reminder_count).toBe(0);
  });

  it("an opt-out recorded elsewhere suppresses the reminder at fire time", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    const brandId = await brandIdFor(r.tenant, n.brand);
    const shipmentId = await shipmentIdFor(r.tenant, n.awb);
    await new D1SuppressionStore(env.DB, r.clock).record({ tenantId: r.tenant, brandId, scope: "shipment", contactHmac: "a".repeat(64), shipmentId, source: "operator" });
    r.clock.set(WED_10_IST + 120 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toEqual({ kind: "done", result: "SUPPRESSED" });
    expect(await outbound(r.tenant, id)).toBe(1);
    expect(await conv(r.tenant, id)).toMatchObject({ reminder_status: "suppressed", reminder_count: 0 });
    expect(await events(r.tenant, id)).toContain("reminder_suppressed");
  });

  it("human takeover cancels the reminder", async () => {
    const r = rig();
    const { id } = await opened(r);
    await env.DB.prepare("INSERT OR IGNORE INTO users (id, tenant_id, email_hmac, display_name, role, created_at) VALUES ('usr_rem_1', ?, ?, 'Ops', 'ops_agent', ?)").bind(r.tenant, "f".repeat(64), WED_10_IST).run();
    await takeoverConversation(r.e, r.deps, r.tenant, id, "usr_rem_1");
    r.clock.set(WED_10_IST + 300 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toMatchObject({ kind: "done" });
    expect(await outbound(r.tenant, id)).toBe(1);
  });

  it("R1 at fire time: an NDR closed in the TMS meanwhile gets no reminder", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    // Closed on the TMS by an RTO (the shipment agrees with the closed NDR).
    r.api.ndrs.get(n.awb)!.status = "closed";
    r.api.tms.shipments.get(n.awb)!.status = "RTO_CONFIRMED";
    r.clock.set(WED_10_IST + 120 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toEqual({ kind: "done", result: "INELIGIBLE:NDR_CLOSED" });
    expect(await outbound(r.tenant, id)).toBe(0 + 1);
    expect(await conv(r.tenant, id)).toMatchObject({ state: "ineligible", reminder_status: "suppressed", reminder_count: 0 });
  });

  it("R1 at fire time: NDR closed but the shipment still a plain NDR (disagreement) -> Ops, no reminder", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    r.api.ndrs.get(n.awb)!.status = "closed";
    r.clock.set(WED_10_IST + 120 * MIN);
    expect(await fireTimer(r.e, r.deps, r.tenant, id)).toEqual({ kind: "done", result: "INELIGIBLE:NDR_SHIPMENT_CONFLICT" });
    expect(await outbound(r.tenant, id)).toBe(1);
    expect(await conv(r.tenant, id)).toMatchObject({ state: "needs_ops_review", reminder_status: "suppressed", reminder_count: 0 });
    expect(await events(r.tenant, id)).toContain("escalated_to_ops");
  });

  it("R1 at fire time: an unreadable TMS means no reminder and Ops review (fail closed)", async () => {
    const r = rig();
    const { n, id } = await opened(r);
    r.api.tms.injectReadFault("read_error", "read_error", "read_error", "read_error", "read_error", "read_error");
    r.api.lookupFailures = 10;
    r.clock.set(WED_10_IST + 120 * MIN);
    const out = await fireTimer(r.e, r.deps, r.tenant, id);
    expect(out).toMatchObject({ kind: "done" });
    expect(await outbound(r.tenant, id)).toBe(1);
    expect((await conv(r.tenant, id))!.state).toBe("needs_ops_review");
    expect(await events(r.tenant, id)).toContain("escalated_to_ops");
    void n;
  });

  it("closed / quarantined / no-contact cases never schedule a reminder", async () => {
    const r = rig();
    const closed = r.api.addNdr(r.ndr(), { status: "closed" });
    const unknown = r.api.addNdr(r.ndr({ reason_code: "NEW_CODE" }));
    const nocontact = r.api.addNdr(r.ndr({ customer: { name: "Synthetic Person", phone: "123", preferred_language: "en" } }));
    for (const n of [closed, unknown, nocontact]) {
      const s = await r.start(n.awb);
      expect(await jobs(r.tenant, s.body.conversation_id)).toEqual([]);
      expect(await actorFor(r.e, s.body.conversation_id).timerState()).toBeNull();
    }
  });
});

describe("reminder mechanism: DO alarm and cron recovery", () => {
  it("the alarm runs the D1 workflow; a duplicate alarm is a no-op", async () => {
    const r = rig();
    const { id } = await opened(r);
    await r.say(id, "tomorrow morning please"); // customer replied: the alarm must decide 'not needed' (no TMS call)
    const stub = actorFor(r.e, id);
    await stub.scheduleTimer("reminder", Date.now() + MIN, { tenantId: r.tenant, conversationId: id });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.timerState())).toMatchObject({ result: "done:NOT_NEEDED" });
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    expect(await outbound(r.tenant, id)).toBe(2);
  });

  it("cron sweep re-arms a lost alarm for an overdue job exactly once (D1 is the source of truth)", async () => {
    const r = rig();
    const { id } = await opened(r);
    await r.say(id, "tomorrow morning please");
    // The sweep is global: retire every other test's scheduled job in this test database so
    // only this conversation is recovered (no background alarms for unrelated fixtures).
    await env.DB.prepare("UPDATE reminder_jobs SET status = 'cancelled' WHERE status = 'scheduled' AND conversation_id <> ?").bind(id).run();
    // Simulate a lost alarm with a job still scheduled in D1.
    await env.DB.prepare("UPDATE reminder_jobs SET status = 'scheduled', due_at = ? WHERE tenant_id = ? AND conversation_id = ?").bind(Date.now() - 10 * MIN, r.tenant, id).run();
    const stub = actorFor(r.e, id);
    await stub.cancelTimer();
    const now = Date.now();
    expect(await sweepDueReminders(r.e, now)).toBe(1);
    await runDurableObjectAlarm(stub); // may already be running: an alarm set for "now" can fire at once
    for (let i = 0; i < 50 && (await jobs(r.tenant, id))[0]!.status === "scheduled"; i++) await new Promise((res) => setTimeout(res, 20));
    expect(await jobs(r.tenant, id)).toMatchObject([{ kind: "reminder", status: "cancelled" }]);
    expect(await sweepDueReminders(r.e, Date.now())).toBe(0); // D1 resolved: nothing left to recover
    expect(await runDurableObjectAlarm(stub)).toBe(false);
    expect(await outbound(r.tenant, id)).toBe(2); // the customer had replied: no reminder
  });
});
