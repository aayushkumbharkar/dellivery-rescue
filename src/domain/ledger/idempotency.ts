/**
 * Idempotency keys and canonical payload binding.
 *
 * Live finding (Stage 0.5): the TMS returns the ORIGINAL result when a key is
 * reused with a different payload, silently dropping the new payload. So every
 * key is bound to the SHA-256 of a canonical payload, and a mismatch is rejected
 * locally before any network call. D1 enforces the same rule with
 * UNIQUE(tenant_id, idempotency_key) plus an immutability trigger.
 */
import type { ActionType } from "../../shared/contracts/domain";

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
      return JSON.stringify(value);
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonicalJson: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort();
      return `{${keys
        .map((k) => {
          if (obj[k] === undefined) throw new TypeError(`canonicalJson: undefined at "${k}"`);
          return `${JSON.stringify(k)}:${canonicalJson(obj[k])}`;
        })
        .join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof value}`);
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function payloadHash(actionType: ActionType, awb: string, payload: unknown): Promise<string> {
  return sha256Hex(canonicalJson({ v: 1, actionType, awb, payload }));
}

export interface LogicalActionId {
  tenantId: string;
  shipmentId: string;
  actionType: ActionType;
  actionVersion: number;
}

/** One stable key per logical action; never regenerated for an HTTP retry. */
export async function deriveIdempotencyKey(a: LogicalActionId): Promise<string> {
  const h = await sha256Hex(canonicalJson({ v: 1, ...a }));
  return `dr1-${h.slice(0, 40)}`;
}

export class IdempotencyConflictError extends Error {
  readonly code = "IDEMPOTENCY_PAYLOAD_CONFLICT";
  constructor() {
    super("Idempotency key already bound to a different payload");
  }
}

export interface IdempotencyRegistry {
  /** "created" on first bind, "existing" on a same-payload retry; throws on conflict. */
  bind(tenantId: string, key: string, payloadHash: string): "created" | "existing";
}

export class InMemoryIdempotencyRegistry implements IdempotencyRegistry {
  private readonly bindings = new Map<string, string>();
  bind(tenantId: string, key: string, hash: string): "created" | "existing" {
    const k = `${tenantId}\u0000${key}`;
    const existing = this.bindings.get(k);
    if (existing === undefined) {
      this.bindings.set(k, hash);
      return "created";
    }
    if (existing !== hash) throw new IdempotencyConflictError();
    return "existing";
  }
}
