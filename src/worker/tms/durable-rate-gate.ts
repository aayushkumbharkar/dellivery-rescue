/**
 * RateGate backed by the TmsKeyGate Durable Object: one budget per TMS key,
 * shared by every isolate, request and cron run. The DO is addressed by the
 * HMAC fingerprint of the key, so the raw key never appears in a DO ID.
 */
import { tmsKeyFingerprint } from "../../domain/privacy/crypto";
import { RateGateDeferred, type Priority, type RateGate } from "../../tms/rate-gate";
import type { TmsKeyGate } from "../durable/tms-key-gate";

export interface DurableRateGateOptions {
  sleep?: (ms: number) => Promise<void>;
  /** Longest a caller will wait for a slot inside this invocation. */
  maxWaitMs?: number;
}

export class DurableRateGate implements RateGate {
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(
    private readonly stub: DurableObjectStub<TmsKeyGate>,
    private readonly o: DurableRateGateOptions = {},
  ) {
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async acquire(priority: Priority): Promise<{ waitMs: number }> {
    const r = await this.stub.reserve(priority, Date.now(), this.o.maxWaitMs);
    if (!r.granted) throw new RateGateDeferred(r.waitMs);
    if (r.waitMs > 0) await this.sleep(r.waitMs);
    return { waitMs: r.waitMs };
  }

  async pause(retryAfterSeconds: number): Promise<void> {
    await this.stub.pause(retryAfterSeconds);
  }
}

/** The TmsKeyGate stub for a key, addressed by its keyed fingerprint. */
export async function keyGateStub(ns: DurableObjectNamespace<TmsKeyGate>, identityHmacKeyB64: string, tmsApiKey: string): Promise<{ stub: DurableObjectStub<TmsKeyGate>; fingerprint: string }> {
  const fingerprint = await tmsKeyFingerprint(identityHmacKeyB64, tmsApiKey);
  return { stub: ns.get(ns.idFromName(`tms-key:${fingerprint}`)), fingerprint };
}
