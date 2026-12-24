/**
 * TMS webhook receiver: POST /api/webhooks/tms/:tenantId/:token
 *
 * The TMS documents NO signature header (and Stage 0.5 showed it accepts any
 * registration body), so we do not invent one. Instead:
 *  - the registered URL carries an unguessable per-tenant path token,
 *    HMAC(WEBHOOK_SECRET, tenant), compared in constant time; wrong or missing
 *    -> 404 (indistinguishable from an unknown route);
 *  - the payload is untrusted DATA: only an AWB-shaped string is extracted;
 *    the NDR is re-read from the TMS and ingested through the same deduping
 *    path as the poller, so a forged or replayed body can at most trigger one
 *    rate-limited re-read of a real AWB;
 *  - raw bodies are never stored (they may contain PII): only sha256 + size;
 *  - duplicate bodies within the dedupe window skip the TMS re-read;
 *  - out-of-order delivery is harmless: the re-read is the current truth.
 * The route returns 202 immediately; the re-read runs in waitUntil.
 */
import { Hono } from "hono";
import { hmacSha256Hex } from "../../domain/privacy/crypto";
import { sha256Hex } from "../../domain/ledger/idempotency";
import type { TmsClient } from "../../tms/port";
import type { AppEnv } from "../env";
import { NdrIngestor } from "../ingest/ndr-ingestor";
import { tmsClientForTenant, type ClientDeps } from "../tms/client-factory";

export const MAX_WEBHOOK_BYTES = 64 * 1024;
export const WEBHOOK_DEDUPE_WINDOW_MS = 10 * 60_000;
const AWB_RE = /^[A-Za-z0-9_-]{4,40}$/;

export function webhookToken(secretB64: string, tenantId: string): Promise<string> {
  return hmacSha256Hex(secretB64, `tms_webhook:v1|${tenantId}`);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/** Tolerant AWB extraction from an untrusted payload: a few documented-ish shapes, nothing else. */
export function extractAwb(json: unknown): string | null {
  const pick = (o: unknown): unknown => (o && typeof o === "object" ? (o as Record<string, unknown>).awb : undefined);
  const root = json as Record<string, unknown> | null;
  for (const cand of [pick(root), pick(root?.data), pick(root?.ndr), pick(root?.payload), pick(root?.shipment)]) {
    if (typeof cand === "string" && AWB_RE.test(cand)) return cand;
  }
  return null;
}

export type WebhookOutcome = "ingested" | "duplicate" | "not_found" | "ignored" | "invalid" | "tms_error";

export interface WebhookDeps extends ClientDeps {
  /** Test seam: supply a client instead of building one from stored credentials. */
  clientFor?: (env: AppEnv, tenantId: string) => Promise<TmsClient | null>;
  now?: () => number;
}

/** Re-read + ingest for one received webhook. Records the receipt (no body). */
export async function processWebhook(
  env: AppEnv,
  tenantId: string,
  receipt: { sha256: string; bytes: number; awb: string | null; parsed: boolean },
  deps: WebhookDeps = {},
): Promise<{ outcome: WebhookOutcome; detail: string | null }> {
  const now = deps.now?.() ?? Date.now();
  let outcome: WebhookOutcome;
  let detail: string | null = null;
  if (!receipt.parsed) outcome = "invalid";
  else if (!receipt.awb) outcome = "ignored";
  else {
    const dup = await env.DB.prepare("SELECT 1 FROM webhook_events WHERE tenant_id = ? AND body_sha256 = ? AND received_at > ? AND outcome IN ('ingested', 'duplicate') LIMIT 1")
      .bind(tenantId, receipt.sha256, now - WEBHOOK_DEDUPE_WINDOW_MS)
      .first();
    if (dup) outcome = "duplicate";
    else {
      const client = await (deps.clientFor ? deps.clientFor(env, tenantId) : tmsClientForTenant(env, tenantId, "background", deps));
      if (!client) {
        outcome = "tms_error";
        detail = "NO_CREDENTIAL";
      } else {
        const r = await client.lookupNdr(receipt.awb);
        if (r.kind !== "ok") {
          outcome = "tms_error";
          detail = r.kind === "rate_limited" ? "RATE_LIMITED" : r.kind === "error" ? (r.code ?? "ERROR") : r.kind.toUpperCase();
        } else if (r.value === null) outcome = "not_found";
        else {
          const ing = new NdrIngestor(env.DB, { dataKeyB64: env.DATA_ENCRYPTION_KEY ?? "", identityHmacKeyB64: env.IDENTITY_HMAC_KEY ?? "" });
          const s = await ing.ingest(tenantId, [r.value.ndr], "webhook", r.value.status, now);
          outcome = s.new > 0 ? "ingested" : s.invalid > 0 ? "invalid" : "duplicate";
          if (s.closedMarked) detail = "TMS_CLOSED";
        }
      }
    }
  }
  await env.DB.prepare(
    "INSERT INTO webhook_events (tenant_id, received_at, body_sha256, body_bytes, awb, outcome, detail_code, processed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(tenantId, now, receipt.sha256, receipt.bytes, receipt.awb, outcome, detail, deps.now?.() ?? Date.now())
    .run();
  return { outcome, detail };
}

export function webhookRoutes(deps: WebhookDeps = {}) {
  const r = new Hono<{ Bindings: AppEnv }>();
  const notFound = { error: { code: "NOT_FOUND", message: "Not found" } };

  r.post("/tms/:tenantId/:token", async (c) => {
    const secret = c.env.WEBHOOK_SECRET;
    const { tenantId, token } = c.req.param();
    if (!secret || !/^[A-Za-z0-9_]{1,64}$/.test(tenantId)) return c.json(notFound, 404);
    if (!constantTimeEqual(token, await webhookToken(secret, tenantId))) return c.json(notFound, 404);
    const tenant = await c.env.DB.prepare("SELECT 1 FROM tenants WHERE id = ?").bind(tenantId).first();
    if (!tenant) return c.json(notFound, 404);

    const declared = Number(c.req.header("content-length") ?? "0");
    if (declared > MAX_WEBHOOK_BYTES) return c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Payload too large" } }, 413);
    const text = await c.req.text();
    if (text.length > MAX_WEBHOOK_BYTES) return c.json({ error: { code: "PAYLOAD_TOO_LARGE", message: "Payload too large" } }, 413);

    let parsed = true;
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      parsed = false;
    }
    const receipt = { sha256: await sha256Hex(text), bytes: text.length, awb: parsed ? extractAwb(json) : null, parsed };
    const work = processWebhook(c.env, tenantId, receipt, deps).catch((e: unknown) => {
      console.error(JSON.stringify({ level: "error", event: "webhook_process_failed", error: e instanceof Error ? e.name : "unknown" }));
    });
    try {
      c.executionCtx.waitUntil(work);
    } catch {
      await work; // no execution context (e.g. app.request in tests)
    }
    // Same answer whatever the payload: no oracle for AWB existence.
    return c.json({ accepted: true }, 202);
  });
  return r;
}
