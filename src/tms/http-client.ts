/**
 * HTTP adapter for the Dellivery TMS (Fetch API only; runs in Workers and Node).
 *
 *  - Base URL and key come from configuration; the key is sent only as
 *    `Authorization: Bearer` and never logged, returned or put in diagnostics.
 *  - Every HTTP attempt acquires a RateGate slot (shared TmsKeyGate in the Worker).
 *  - GET: bounded exponential backoff with full jitter on network/timeout/5xx;
 *    429 pauses the key for Retry-After and retries within a small budget;
 *    ordinary 4xx are never retried.
 *  - POST (writes): exactly ONE attempt. 5xx/timeout/network/unreadable 2xx are
 *    reported as `uncertain`; the ActionExecutor reads before any retry.
 *  - Responses are validated against the shapes observed live
 *    (docs/tms-sandbox-verification.md); safety-critical fields missing ->
 *    `invalid_response` (fail closed). Unknown fields are stripped.
 */
import type { Logger } from "../domain/logging/logger";
import type { ActionType } from "../shared/contracts/domain";
import {
  TmsErrorSchema,
  TmsNdrEventSchema,
  TmsPincodeSchema,
  TmsShipmentSchema,
  TmsWriteResponseSchema,
  type TmsNdrEvent,
  type TmsNdrPage,
  type TmsPincode,
  type TmsShipment,
} from "../shared/contracts/tms";
import { z } from "zod";
import type { BeforeSend, NdrListStatus, NdrLookup, ReadOutcome, TmsClient, TmsDiag, WebhookOutcome, WriteOutcome } from "./port";
import { WRITE_ROUTE } from "./port";
import { RateGateDeferred, type Priority, type RateGate } from "./rate-gate";
import { TmsMetrics } from "./metrics";

export interface HttpTmsClientOptions {
  baseUrl: string;
  apiKey: string;
  gate: RateGate;
  /** Priority of this client's requests (pollers use "background"). */
  priority?: Priority;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
  timeoutMs?: number;
  /** Total GET attempts for network/timeout/5xx (first try included). */
  readMaxAttempts?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  /** Extra GET attempts allowed after a 429 (each waits for the paused gate). */
  max429Retries?: number;
  /** A 429 asking for longer than this is returned to the caller instead of waited out. */
  maxRetryAfterWaitS?: number;
  metrics?: TmsMetrics;
  logger?: Logger;
  /** Hosts a webhook may be registered for. Empty = registration refused. */
  allowedWebhookHosts?: readonly string[];
}

type Raw =
  | { kind: "response"; status: number; headers: Headers; json: unknown; latencyMs: number }
  | { kind: "timeout"; latencyMs: number }
  | { kind: "network"; latencyMs: number }
  /** Not sent: the rate budget's next slot is beyond this caller's wait limit. */
  | { kind: "deferred"; latencyMs: 0; retryAfterSeconds: number }
  /** Not sent: `beforeSend` refused it. */
  | { kind: "refused"; latencyMs: 0; code: string };

const NdrEnvelopeSchema = z.object({
  data: z.array(z.unknown()),
  page: z.number().int(),
  per_page: z.number().int(),
  total: z.number().int(),
  next_page: z.number().int().nullable(),
});

const LookupItemSchema = TmsNdrEventSchema.extend({ status: z.enum(["open", "closed"]).optional() });

export function parseRetryAfter(h: string | null): number | null {
  if (!h) return null;
  const n = Number(h.trim());
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
  const d = Date.parse(h);
  return Number.isFinite(d) ? Math.max(0, Math.ceil((d - Date.now()) / 1000)) : null;
}

function errorCode(json: unknown): string | null {
  const p = TmsErrorSchema.safeParse(json);
  return p.success ? p.data.error.code : null;
}

export class HttpTmsClient implements TmsClient {
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly now: () => number;
  readonly metrics: TmsMetrics;

  constructor(private readonly o: HttpTmsClientOptions) {
    if (!o.baseUrl) throw new Error("TMS base URL is not configured");
    if (!o.apiKey) throw new Error("TMS API key is not configured");
    this.base = o.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = o.fetch ?? ((...a) => fetch(...a));
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = o.random ?? Math.random;
    this.now = o.now ?? (() => Date.now());
    this.metrics = o.metrics ?? new TmsMetrics();
  }

  private get priority(): Priority {
    return this.o.priority ?? "interactive";
  }

  /** One rate-limited HTTP attempt. */
  private async send(method: "GET" | "POST", path: string, body?: unknown, idempotencyKey?: string, beforeSend?: BeforeSend): Promise<Raw & { waitMs: number }> {
    let waitMs: number;
    try {
      ({ waitMs } = await this.o.gate.acquire(this.priority));
    } catch (e) {
      if (e instanceof RateGateDeferred) {
        this.metrics.deferred++;
        return { kind: "deferred", latencyMs: 0, retryAfterSeconds: Math.max(1, Math.ceil(e.retryAfterMs / 1000)), waitMs: 0 };
      }
      throw e;
    }
    this.metrics.recordWait(waitMs);
    // The wait can be long: what the caller checked before it may no longer hold.
    const refused = await beforeSend?.();
    if (refused) return { kind: "refused", latencyMs: 0, code: refused, waitMs };
    const headers: Record<string, string> = { authorization: `Bearer ${this.o.apiKey}`, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (idempotencyKey) headers["idempotency-key"] = idempotencyKey;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.o.timeoutMs ?? 10_000);
    const t0 = this.now();
    try {
      const res = await this.fetchImpl(`${this.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      let json: unknown = null;
      try {
        json = text.length ? JSON.parse(text) : null;
      } catch {
        json = undefined; // unparseable body
      }
      const latencyMs = this.now() - t0;
      this.metrics.recordResponse(res.status, latencyMs);
      return { kind: "response", status: res.status, headers: res.headers, json, latencyMs, waitMs };
    } catch (e) {
      const latencyMs = this.now() - t0;
      const name = e instanceof Error ? e.name : "";
      if (name === "AbortError" || name === "TimeoutError") {
        this.metrics.timeouts++;
        return { kind: "timeout", latencyMs, waitMs };
      }
      this.metrics.networkErrors++;
      return { kind: "network", latencyMs, waitMs };
    } finally {
      clearTimeout(timer);
    }
  }

  private backoff(attempt: number): number {
    const base = this.o.backoffBaseMs ?? 250;
    const cap = this.o.backoffCapMs ?? 4_000;
    return Math.floor(Math.min(cap, base * 2 ** (attempt - 1)) * this.random()); // full jitter
  }

  private log(op: string, d: TmsDiag): void {
    this.o.logger?.info("tms_request", { op, attempts: d.attempts, status: d.status ?? null, code: d.code ?? null, latency_ms: d.latencyMs ?? null, rate_wait_ms: d.rateWaitMs ?? 0 });
  }

  /** GET with bounded retries; `parse` validates a 2xx body. */
  private async get<T>(op: string, path: string, parse: (json: unknown) => T | undefined): Promise<ReadOutcome<T>> {
    const maxAttempts = this.o.readMaxAttempts ?? 4;
    const max429 = this.o.max429Retries ?? 2;
    let attempts = 0;
    let n429 = 0;
    let failures = 0;
    let rateWaitMs = 0;
    for (;;) {
      attempts++;
      const r = await this.send("GET", path);
      rateWaitMs += r.waitMs;
      const diag: TmsDiag = { op, attempts, rateWaitMs, latencyMs: r.latencyMs };
      if (r.kind === "deferred") {
        diag.code = "RATE_BUDGET_DEFERRED";
        diag.retryAfterSeconds = r.retryAfterSeconds;
        this.log(op, diag);
        return { kind: "rate_limited", retryAfterSeconds: r.retryAfterSeconds, diag };
      }
      if (r.kind === "response") {
        diag.status = r.status;
        if (r.status >= 200 && r.status < 300) {
          const v = r.json === undefined ? undefined : parse(r.json);
          this.log(op, diag);
          if (v === undefined) {
            this.metrics.invalidResponses++;
            return { kind: "invalid_response", diag };
          }
          return { kind: "ok", value: v, diag };
        }
        diag.code = errorCode(r.json);
        if (r.status === 429) {
          const ra = parseRetryAfter(r.headers.get("retry-after")) ?? 60;
          diag.retryAfterSeconds = ra;
          this.metrics.rateLimited++;
          await this.o.gate.pause(ra);
          if (n429 < max429 && ra <= (this.o.maxRetryAfterWaitS ?? 60)) {
            n429++;
            this.metrics.retries++;
            continue; // the next acquire() waits for the paused gate
          }
          this.log(op, diag);
          return { kind: "rate_limited", retryAfterSeconds: ra, diag };
        }
        if (r.status === 404) {
          this.log(op, diag);
          return { kind: "not_found", diag };
        }
        if (r.status < 500) {
          this.log(op, diag);
          return { kind: "rejected", status: r.status, code: diag.code ?? null, diag };
        }
      }
      // 5xx, timeout or network failure: retry within budget.
      failures++;
      if (failures >= maxAttempts) {
        this.log(op, diag);
        const status = r.kind === "response" ? r.status : 0;
        return { kind: "error", retryable: true, status, code: diag.code ?? (r.kind === "response" ? null : r.kind.toUpperCase()), diag };
      }
      this.metrics.retries++;
      await this.sleep(this.backoff(failures));
    }
  }

  /** POST: one attempt, classified. Never retried here. */
  private async post(op: string, path: string, body: unknown, idempotencyKey?: string, beforeSend?: BeforeSend): Promise<{ r: Raw; diag: TmsDiag }> {
    // A deferred POST was never sent, so it is a definite "not applied".
    const r = await this.send("POST", path, body, idempotencyKey, beforeSend);
    const diag: TmsDiag = { op, attempts: 1, rateWaitMs: r.waitMs, latencyMs: r.latencyMs };
    if (r.kind === "deferred") {
      diag.attempts = 0;
      diag.code = "RATE_BUDGET_DEFERRED";
      diag.retryAfterSeconds = r.retryAfterSeconds;
    }
    if (r.kind === "refused") {
      diag.attempts = 0;
      diag.code = r.code;
    }
    if (r.kind === "response") {
      diag.status = r.status;
      if (r.status >= 400) diag.code = errorCode(r.json);
      if (r.status === 429) {
        const ra = parseRetryAfter(r.headers.get("retry-after")) ?? 60;
        diag.retryAfterSeconds = ra;
        this.metrics.rateLimited++;
        await this.o.gate.pause(ra);
      }
    }
    this.log(op, diag);
    return { r, diag };
  }

  // ------------------------------------------------------------------ reads
  listNdr(status: NdrListStatus, page: number, perPage = 50): Promise<ReadOutcome<TmsNdrPage & { invalidRecords: number }>> {
    const q = new URLSearchParams({ status, page: String(page), per_page: String(perPage) });
    return this.get(`list_ndr_${status}`, `/v1/ndr?${q}`, (json) => {
      const env = NdrEnvelopeSchema.safeParse(json);
      if (!env.success) return undefined;
      const data: TmsNdrEvent[] = [];
      let invalid = 0;
      for (const item of env.data.data) {
        const p = TmsNdrEventSchema.safeParse(item);
        if (p.success) data.push(p.data);
        else invalid++;
      }
      return { ...env.data, data, invalidRecords: invalid };
    });
  }

  lookupNdr(awb: string): Promise<ReadOutcome<NdrLookup | null>> {
    const q = new URLSearchParams({ awb });
    return this.get("lookup_ndr", `/v1/ndr?${q}`, (json) => {
      const env = NdrEnvelopeSchema.safeParse(json);
      if (!env.success) return undefined;
      if (env.data.data.length === 0) return null;
      const item = LookupItemSchema.safeParse(env.data.data[0]);
      if (!item.success) return undefined;
      const { status, ...ndr } = item.data;
      return { ndr, status: status ?? null };
    });
  }

  getShipment(awb: string): Promise<ReadOutcome<TmsShipment>> {
    return this.get("get_shipment", `/v1/shipments/${encodeURIComponent(awb)}`, (json) => {
      const p = TmsShipmentSchema.safeParse(json);
      return p.success ? p.data : undefined;
    });
  }

  async getPincode(pincode: string): Promise<ReadOutcome<TmsPincode>> {
    // Non-digit input would only hit the TMS's "No such route" 404 and waste budget.
    if (!/^\d{1,10}$/.test(pincode)) return { kind: "rejected", status: 400, code: "INVALID_PINCODE_FORMAT" };
    return this.get("get_pincode", `/v1/pincodes/${encodeURIComponent(pincode)}`, (json) => {
      const p = TmsPincodeSchema.safeParse(json);
      return p.success ? p.data : undefined;
    });
  }

  // ------------------------------------------------------------------ writes
  async write(actionType: ActionType, awb: string, body: Record<string, unknown>, idempotencyKey: string, beforeSend?: BeforeSend): Promise<WriteOutcome> {
    if (!idempotencyKey) throw new Error("idempotency key is required for every write");
    const { r, diag } = await this.post(`write_${actionType}`, `/v1/shipments/${encodeURIComponent(awb)}/${WRITE_ROUTE[actionType]}`, body, idempotencyKey, beforeSend);
    if (r.kind === "refused") return { kind: "not_sent", code: r.code, diag };
    if (r.kind === "deferred") return { kind: "rate_limited", retryAfterSeconds: r.retryAfterSeconds, diag };
    if (r.kind === "timeout") return { kind: "uncertain", reason: "timeout", diag };
    if (r.kind === "network") return { kind: "uncertain", reason: "network", diag };
    if (r.status >= 200 && r.status < 300) {
      const p = r.json === undefined ? null : TmsWriteResponseSchema.safeParse(r.json);
      if (!p || !p.success) {
        this.metrics.invalidResponses++;
        return { kind: "uncertain", reason: "invalid_response", diag };
      }
      return { kind: "ok", response: p.data, replayed: r.headers.get("idempotent-replay") === "true", diag };
    }
    if (r.status === 429) return { kind: "rate_limited", retryAfterSeconds: diag.retryAfterSeconds ?? 60, diag };
    if (r.status >= 500) return { kind: "uncertain", reason: "server_error", diag };
    return { kind: "rejected", status: r.status, code: diag.code ?? null, diag };
  }

  async createSandboxNdr(body: { reason_code: string; language: string; customer_name: string }): Promise<ReadOutcome<TmsNdrEvent>> {
    const { r, diag } = await this.post("sandbox_create_ndr", "/v1/sandbox/ndr", body);
    if (r.kind === "deferred") return { kind: "rate_limited", retryAfterSeconds: r.retryAfterSeconds, diag };
    if (r.kind !== "response") return { kind: "error", retryable: false, status: 0, code: r.kind.toUpperCase(), diag };
    if (r.status >= 200 && r.status < 300) {
      const p = r.json === undefined ? null : TmsNdrEventSchema.safeParse(r.json);
      return p && p.success ? { kind: "ok", value: p.data, diag } : { kind: "invalid_response", diag };
    }
    if (r.status === 429) return { kind: "rate_limited", retryAfterSeconds: diag.retryAfterSeconds ?? 60, diag };
    if (r.status >= 500) return { kind: "error", retryable: false, status: r.status, code: diag.code ?? null, diag };
    return { kind: "rejected", status: r.status, code: diag.code ?? null, diag };
  }

  async registerWebhook(url: string): Promise<WebhookOutcome> {
    const reason = webhookUrlProblem(url, this.o.allowedWebhookHosts ?? []);
    if (reason) return { kind: "refused", reason };
    const { r, diag } = await this.post("register_webhook", "/v1/webhooks", { url });
    if (r.kind === "refused") throw new Error("unreachable: no beforeSend");
    if (r.kind === "deferred") return { kind: "rate_limited", retryAfterSeconds: r.retryAfterSeconds, diag };
    if (r.kind === "timeout") return { kind: "uncertain", reason: "timeout", diag };
    if (r.kind === "network") return { kind: "uncertain", reason: "network", diag };
    // The TMS accepts any body (Stage 0.5); a 2xx proves nothing about delivery.
    if (r.status >= 200 && r.status < 300) return { kind: "registered", diag };
    if (r.status === 429) return { kind: "rate_limited", retryAfterSeconds: diag.retryAfterSeconds ?? 60, diag };
    if (r.status >= 500) return { kind: "uncertain", reason: "server_error", diag };
    return { kind: "rejected", status: r.status, code: diag.code ?? null, diag };
  }
}

const PLACEHOLDER_HOST = /(^|\.)(example\.(com|org|net)|invalid|test|local|localhost|internal)$/i;
const IP_LITERAL = /^(\d{1,3}\.){3}\d{1,3}$|^\[?[0-9a-f:]+\]?$/i;

/** The TMS validates nothing (Stage 0.5), so we do: https, real host, explicitly allow-listed. */
export function webhookUrlProblem(url: string, allowedHosts: readonly string[]): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return "INVALID_URL";
  }
  if (u.protocol !== "https:") return "HTTPS_REQUIRED";
  const host = u.hostname.toLowerCase();
  if (!host || PLACEHOLDER_HOST.test(host) || IP_LITERAL.test(host)) return "HOST_NOT_ALLOWED";
  if (!allowedHosts.map((h) => h.toLowerCase()).includes(host)) return "HOST_NOT_ALLOWLISTED";
  return null;
}
