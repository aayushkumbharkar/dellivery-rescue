import { beforeEach, describe, expect, it } from "vitest";
import { ActionExecutor } from "../../src/domain/ledger/executor";
import { InMemoryActionLedger } from "../../src/domain/ledger/ledger";
import { FakeClock } from "../../src/domain/time/ist";
import { FakeTms } from "../support/fake-tms";

const WED_10_IST = Date.parse("2026-12-23T10:00:00+05:30");
let clock: FakeClock;
let tms: FakeTms;
let ledger: InMemoryActionLedger;
let exec: ActionExecutor;

const base = { tenantId: "t1", shipmentId: "s1", awb: "AWB1", caseId: "c1", createdBy: "agent" as const };

beforeEach(() => {
  clock = new FakeClock(WED_10_IST);
  tms = new FakeTms(clock);
  tms.seed("AWB1");
  tms.serviceable.add("400021");
  ledger = new InMemoryActionLedger();
  exec = new ActionExecutor(tms, ledger, clock);
});

const reattempt = (date = "2026-12-24", slot = "afternoon") => ({ ...base, actionType: "reattempt" as const, payload: { date, slot, note: "Customer confirmed via chat" } });

describe("verified write-back", () => {
  it("reattempt is written once and verified by a fresh shipment read", async () => {
    const r = await exec.execute(reattempt());
    expect(r).toMatchObject({ outcome: "verified", actionType: "reattempt" });
    expect(tms.appliedWrites).toHaveLength(1);
    expect(ledger.get(r.actionId!)?.status).toBe("verified");
  });
  it("each action type verifies its own fields", async () => {
    expect((await exec.execute({ ...base, actionType: "address_update", payload: { line1: "Flat 1, A Road", landmark: "Near B", city: "Mumbai", pincode: "400021" } })).outcome).toBe("verified");
    expect((await exec.execute({ ...base, actionType: "payment_mode", payload: { mode: "prepaid" } }))).toMatchObject({ outcome: "verified", paymentLink: "https://pay.dellivery.example/AWB1" });
  });
});

describe("lost-write-response simulation", () => {
  it("write applied but response lost -> reconciled by read, never written twice", async () => {
    tms.injectWriteFault("timeout_after_apply");
    const r = await exec.execute(reattempt());
    expect(r.outcome).toBe("verified");
    expect(r.reconciled).toBe(true);
    expect(tms.appliedWrites).toHaveLength(1);
  });
  it("5xx before apply -> effect absent -> retried with the SAME key", async () => {
    tms.injectWriteFault("server_error_before_apply");
    const r = await exec.execute(reattempt());
    expect(r.outcome).toBe("verified");
    const writes = tms.requestLog.filter((x) => x.op === "write:reattempt");
    expect(writes).toHaveLength(2);
    expect(tms.appliedWrites).toHaveLength(1);
    expect(ledger.get(r.actionId!)?.attempts).toBe(2);
  });
  it("uncertain write + failed reconciliation read -> needs_human_review, never claimed", async () => {
    tms.injectWriteFault("timeout_before_apply");
    tms.injectReadFault(undefined as never, "read_error", "read_error", "read_error"); // first read (pre-guard) ok
    const r = await exec.execute(reattempt());
    expect(r.outcome).toBe("needs_human_review");
  });
  it("persistent failure exhausts retries -> needs_human_review", async () => {
    tms.injectWriteFault("server_error_before_apply", "server_error_before_apply", "server_error_before_apply", "server_error_before_apply");
    expect((await exec.execute(reattempt())).outcome).toBe("needs_human_review");
    expect(tms.appliedWrites).toHaveLength(0);
  });
});

describe("dangerous TMS transitions are blocked locally", () => {
  it("new-key duplicate reattempt is refused (TMS would overwrite)", async () => {
    await exec.execute(reattempt("2026-12-24", "afternoon"));
    const second = await exec.execute(reattempt("2026-12-26", "morning"));
    expect(second).toMatchObject({ outcome: "blocked", code: "REATTEMPT_ALREADY_ACTIVE" });
    expect(tms.appliedWrites.filter((w) => w.actionType === "reattempt")).toHaveLength(1);
    expect(tms.shipments.get("AWB1")!.next_attempt).toEqual({ date: "2026-12-24", slot: "afternoon" });
  });
  it("a booking made outside our ledger is not overwritten -> human review", async () => {
    tms.shipments.get("AWB1")!.next_attempt = { date: "2026-12-25", slot: "morning" };
    tms.shipments.get("AWB1")!.status = "REATTEMPT_SCHEDULED";
    expect(await exec.execute(reattempt())).toMatchObject({ outcome: "blocked", code: "BOOKING_CHANGE_REQUIRES_HUMAN" });
  });
  it("attempt to reschedule after RTO is refused (TMS would accept it)", async () => {
    expect((await exec.execute({ ...base, actionType: "rto", payload: { reason: "Customer confirmed not ordered" } })).outcome).toBe("verified");
    expect(await exec.execute(reattempt())).toMatchObject({ outcome: "blocked", code: "RTO_TERMINAL" });
    expect(tms.shipments.get("AWB1")!.status).toBe("RTO_CONFIRMED");
  });
  it("same idempotency key with a conflicting payload is rejected before any network call", async () => {
    const r1 = await exec.execute(reattempt("2026-12-24", "afternoon"));
    const before = tms.requestLog.length;
    await expect(ledger.assertBinding("t1", ledger.get(r1.actionId!)!.idempotencyKey, "f".repeat(64))).rejects.toThrow(/IDEMPOTENCY|bound/);
    expect(tms.requestLog.length).toBe(before);
  });
  it("concurrent confirmed actions on one AWB produce exactly one write", async () => {
    const [a, b] = await Promise.all([exec.execute(reattempt("2026-12-24", "afternoon")), exec.execute(reattempt("2026-12-24", "afternoon"))]);
    const outcomes = [a.outcome, b.outcome].sort();
    expect(outcomes).toEqual(["blocked", "verified"]);
    expect(tms.appliedWrites).toHaveLength(1);
  });
  it("Sunday is never submitted (policy validation precedes the ledger)", async () => {
    clock.set(Date.parse("2026-12-25T10:00:00+05:30"));
    expect(await exec.execute(reattempt("2026-12-27", "morning"))).toMatchObject({ outcome: "blocked", code: "SUNDAY" });
    expect(tms.requestLog.some((x) => x.op.startsWith("write"))).toBe(false);
  });
  it("opt-out then reattempt: refused locally", async () => {
    expect((await exec.execute({ ...base, actionType: "opt_out", payload: {} })).outcome).toBe("verified");
    expect(await exec.execute(reattempt())).toMatchObject({ outcome: "blocked", code: "OPTED_OUT" });
  });
  it("definite 4xx rejection is recorded as failed (e.g. unserviceable PIN)", async () => {
    const r = await exec.execute({ ...base, actionType: "address_update", payload: { line1: "Flat 1, A Road", landmark: "Near B", city: "Mumbai", pincode: "000000" } });
    expect(r).toMatchObject({ outcome: "failed", code: "NOT_SERVICEABLE" });
  });
});
