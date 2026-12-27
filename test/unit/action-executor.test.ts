import { beforeEach, describe, expect, it } from "vitest";
import { ACTION_LEASE_MS, ActionExecutor } from "../../src/domain/ledger/executor";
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
    expect(ledger.peek(r.actionId!)?.status).toBe("verified");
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
    expect(ledger.peek(r.actionId!)?.attempts).toBe(2);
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
    await expect(ledger.assertBinding("t1", ledger.peek(r1.actionId!)!.idempotencyKey, "f".repeat(64))).rejects.toThrow(/IDEMPOTENCY|bound/);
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

describe("Stage 2 ledger semantics", () => {
  it("every retry of one logical action reuses the exact same idempotency key", async () => {
    tms.injectWriteFault("server_error_before_apply", "timeout_before_apply");
    const r = await exec.execute(reattempt());
    expect(r.outcome).toBe("verified");
    const keys = tms.requestLog.filter((x) => x.op === "write:reattempt").map((x) => x.key);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(ledger.peek(r.actionId!)!.attemptsMeta.map((a) => a.outcome)).toEqual(["uncertain", "uncertain", "ok"]);
  });

  it("429 on a write is definitely-not-applied: retried with the same key after the pause", async () => {
    tms.injectWriteFault("rate_limited");
    const r = await exec.execute(reattempt());
    expect(r.outcome).toBe("verified");
    expect(ledger.peek(r.actionId!)!.attemptsMeta.map((a) => a.outcome)).toEqual(["rate_limited", "ok"]);
    expect(tms.appliedWrites).toHaveLength(1);
  });

  it("verification evidence records field names only, never values", async () => {
    const r = await exec.execute({ ...base, actionType: "address_update", payload: { line1: "Flat 1, A Road", landmark: "Near B", city: "Mumbai", pincode: "400021" } });
    const ev = ledger.peek(r.actionId!)!.verification!;
    expect(ev).toMatchObject({ verified: true, mismatchedFields: [], source: "fresh_read" });
    const json = JSON.stringify(ev);
    for (const v of ["Flat 1", "Near B", "400021"]) expect(json).not.toContain(v);
  });

  it("a verified opt-out does not block completion/reconciliation of an already-running action", async () => {
    // A reattempt was claimed and applied at the TMS, then the worker died before verifying.
    const claimed = await ledger.create({
      ...base, actionType: "reattempt", idempotencyKey: "dr1-crashed", payloadHash: "a".repeat(64), actionVersion: 1,
      payload: { date: "2026-12-24", slot: "afternoon", note: "Customer confirmed via chat" }, leaseUntil: clock.now() + 1000, now: clock.now(),
    });
    await ledger.update(claimed.id, { status: "in_flight", attempts: 1, now: clock.now() });
    await tms.write("reattempt", "AWB1", claimed.payload, claimed.idempotencyKey);
    // Customer sends STOP meanwhile.
    expect((await exec.execute({ ...base, actionType: "opt_out", payload: {} })).outcome).toBe("verified");
    // Lease expires; recovery reconciles by reading, never by resending.
    clock.advance(5_000);
    expect((await ledger.findStale(clock.now(), 10)).map((a) => a.id)).toEqual([claimed.id]);
    const writesBefore = tms.requestLog.filter((x) => x.op.startsWith("write")).length;
    const rec = await exec.recover(claimed.id);
    expect(rec).toMatchObject({ outcome: "verified", reconciled: true });
    expect(tms.requestLog.filter((x) => x.op.startsWith("write")).length).toBe(writesBefore);
  });

  it("stale claim whose write never landed is retried with the SAME key", async () => {
    const claimed = await ledger.create({
      ...base, actionType: "rto", idempotencyKey: "dr1-stale", payloadHash: "b".repeat(64), actionVersion: 1,
      payload: { reason: "Customer says not ordered" }, leaseUntil: clock.now() + 1000, now: clock.now(),
    });
    clock.advance(5_000);
    const rec = await exec.recover(claimed.id);
    expect(rec.outcome).toBe("verified");
    expect(tms.requestLog.filter((x) => x.op === "write:rto").map((x) => x.key)).toEqual(["dr1-stale"]);
  });

  it("a stale booking is not re-sent once the TMS shows an RTO", async () => {
    const claimed = await ledger.create({
      ...base, actionType: "reattempt", idempotencyKey: "dr1-after-rto", payloadHash: "e".repeat(64), actionVersion: 1,
      payload: { date: "2026-12-24", slot: "afternoon", note: "x" }, leaseUntil: clock.now() + 1000, now: clock.now(),
    });
    await tms.write("rto", "AWB1", { reason: "Customer says not ordered" }, "elsewhere");
    clock.advance(5_000);
    expect(await exec.recover(claimed.id)).toMatchObject({ outcome: "failed", code: "RTO_TERMINAL" });
    expect(tms.requestLog.filter((x) => x.op === "write:reattempt")).toHaveLength(0);
  });

  describe("an opt-out that lands while a write is running (owner policy 1)", () => {
    const suppressed = new Set<string>();
    const writes = () => tms.requestLog.filter((x) => x.op === "write:reattempt").length;
    /** The opt-out is recorded while the TMS is handling write number `n`. */
    const optOutDuringWrite = (n: number) => {
      const real = tms.write.bind(tms);
      let i = 0;
      // After the last check before sending: the request is already on its way.
      tms.write = (type, awb, body, key, beforeSend) =>
        real(type, awb, body, key, async () => {
          const code = (await beforeSend?.()) ?? null;
          if (++i === n) suppressed.add("s1");
          return code;
        });
    };
    beforeEach(() => {
      suppressed.clear();
      ledger = new InMemoryActionLedger(() => suppressed.size > 0);
      exec = new ActionExecutor(tms, ledger, clock);
    });

    it("recorded before the first write: nothing is sent", async () => {
      suppressed.add("s1");
      const r = await exec.execute(reattempt());
      expect(r).toMatchObject({ outcome: "blocked", code: "OPTED_OUT" });
      expect(ledger.peek(r.actionId!)!.status).toBe("cancelled");
      expect(writes()).toBe(0);
    });

    /** The opt-out is recorded while attempt `n` waits for its rate slot. */
    const optOutDuringWait = (n: number) => {
      const real = tms.write.bind(tms);
      let i = 0;
      tms.write = async (...a: Parameters<typeof real>) => {
        if (++i === n) suppressed.add("s1");
        return real(...a);
      };
    };

    it("recorded while the write waits for a rate slot: nothing is sent, and it is cancelled", async () => {
      optOutDuringWait(1);
      const r = await exec.execute(reattempt());
      expect(r).toMatchObject({ outcome: "blocked", code: "OPTED_OUT" });
      expect(ledger.peek(r.actionId!)).toMatchObject({ status: "cancelled", attemptsMeta: [{ n: 1, outcome: "not_sent", code: "OPTED_OUT" }] });
      expect(writes()).toBe(0);
    });

    it("recorded while the retry of an ambiguous write waits: not re-sent, not called cancelled", async () => {
      tms.injectWriteFault("timeout_before_apply");
      optOutDuringWait(2);
      const r = await exec.execute(reattempt());
      expect(r).toMatchObject({ outcome: "deferred", code: "OPTED_OUT" });
      expect(ledger.peek(r.actionId!)!.status).toBe("unknown");
      expect(writes()).toBe(1);
    });

    it("the caller's own refusal is asked at the same moment; an ambiguous write then goes to a person", async () => {
      let taken = false;
      exec = new ActionExecutor(tms, ledger, clock, async () => (taken ? "TAKEN_OVER" : null));
      taken = true;
      expect(await exec.execute(reattempt())).toMatchObject({ outcome: "blocked", code: "TAKEN_OVER" });
      expect(writes()).toBe(0);
      taken = false;
      tms.injectWriteFault("timeout_before_apply");
      const real = tms.write.bind(tms);
      tms.write = async (...a: Parameters<typeof real>) => {
        const w = await real(...a);
        taken = true;
        return w;
      };
      expect(await exec.execute(reattempt())).toMatchObject({ outcome: "needs_human_review", code: "TAKEN_OVER" });
      expect(writes()).toBe(1);
    });

    it("ambiguous write that landed: its real outcome is recorded, and nothing more is sent", async () => {
      tms.injectWriteFault("timeout_after_apply");
      optOutDuringWrite(1);
      expect(await exec.execute(reattempt())).toMatchObject({ outcome: "verified", reconciled: true });
      expect(writes()).toBe(1);
    });

    it("ambiguous write not seen yet: no retry, not called cancelled; recovery settles it after the lease", async () => {
      tms.injectWriteFault("timeout_before_apply");
      optOutDuringWrite(1);
      const r = await exec.execute(reattempt());
      expect(r).toMatchObject({ outcome: "deferred", code: "OPTED_OUT" });
      expect(ledger.peek(r.actionId!)!.status).toBe("unknown");
      clock.advance(ACTION_LEASE_MS + 1);
      expect(await exec.recover(r.actionId!)).toMatchObject({ outcome: "blocked", code: "OPTED_OUT" });
      expect(ledger.peek(r.actionId!)!.status).toBe("cancelled");
      expect(writes()).toBe(1);
    });

    it("ambiguous write that lands late is recorded as verified, not as cancelled", async () => {
      tms.injectWriteFault("timeout_before_apply");
      optOutDuringWrite(1);
      const r = await exec.execute(reattempt());
      const a = ledger.peek(r.actionId!)!;
      await tms.write("reattempt", "AWB1", a.payload, a.idempotencyKey); // the delayed request arrives
      const sent = writes();
      clock.advance(ACTION_LEASE_MS + 1);
      expect(await exec.recover(r.actionId!)).toMatchObject({ outcome: "verified", reconciled: true });
      expect(writes()).toBe(sent);
    });

    it("a rate-limited (definitely not applied) write is not retried either", async () => {
      tms.injectWriteFault("rate_limited");
      optOutDuringWrite(1);
      expect(await exec.execute(reattempt())).toMatchObject({ outcome: "blocked", code: "OPTED_OUT" });
      expect(writes()).toBe(1);
    });

    it("the opt-out itself is still written", async () => {
      suppressed.add("s1");
      expect((await exec.execute({ ...base, actionType: "opt_out", payload: {} })).outcome).toBe("verified");
    });
  });

  it("two workers recovering the same stale action: only one claims it", async () => {
    const claimed = await ledger.create({
      ...base, actionType: "rto", idempotencyKey: "dr1-race", payloadHash: "c".repeat(64), actionVersion: 1,
      payload: { reason: "Customer says not ordered" }, leaseUntil: clock.now() + 1000, now: clock.now(),
    });
    clock.advance(5_000);
    const [a, b] = await Promise.all([exec.recover(claimed.id), exec.recover(claimed.id)]);
    const outcomes = [a.outcome, b.outcome].sort();
    expect(outcomes).toEqual(["deferred", "verified"]);
    expect([a.code, b.code]).toContain("RECOVERY_NOT_CLAIMED");
    expect(tms.requestLog.filter((x) => x.op === "write:rto")).toHaveLength(1);
  });

  it("recovery does not steal an action whose lease is still live", async () => {
    const claimed = await ledger.create({
      ...base, actionType: "rto", idempotencyKey: "dr1-live", payloadHash: "d".repeat(64), actionVersion: 1,
      payload: { reason: "r" }, leaseUntil: clock.now() + 60_000, now: clock.now(),
    });
    expect(await exec.recover(claimed.id)).toMatchObject({ outcome: "deferred", code: "RECOVERY_NOT_CLAIMED" });
    expect(tms.requestLog.filter((x) => x.op.startsWith("write"))).toHaveLength(0);
  });

  it("an opted-out shipment refuses an operator-initiated write too (owner policy 1)", async () => {
    await exec.execute({ ...base, actionType: "opt_out", payload: {} });
    expect((await exec.execute({ ...base, actionType: "rto", createdBy: "operator", payload: { reason: "Ops decision" } }))).toMatchObject({ outcome: "blocked", code: "OPTED_OUT" });
  });

  it("opt-out can still be recorded after a verified RTO", async () => {
    await exec.execute({ ...base, actionType: "rto", payload: { reason: "Customer says not ordered" } });
    expect((await exec.execute({ ...base, actionType: "opt_out", payload: {} })).outcome).toBe("verified");
  });

  it("a consumed reattempt (courier attempted, new NDR) releases the booking slot; history stays verified", async () => {
    const first = await exec.execute(reattempt("2026-12-24", "afternoon"));
    // The 24th attempt failed again: TMS shows a fresh NDR; ingestion consumes the old booking.
    const s = tms.shipments.get("AWB1")!;
    s.status = "NDR";
    s.next_attempt = null;
    expect(await ledger.consumeReattempts("t1", "s1", clock.now())).toBe(1);
    const second = await exec.execute(reattempt("2026-12-26", "morning"));
    expect(second.outcome).toBe("verified");
    expect(ledger.peek(first.actionId!)!.status).toBe("verified");
  });

  it("duplicate opt-out requests are a no-op", async () => {
    await exec.execute({ ...base, actionType: "opt_out", payload: {} });
    expect((await exec.execute({ ...base, actionType: "opt_out", payload: {} })).outcome).toBe("noop");
  });
});
