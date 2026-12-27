/**
 * Stage 3 conversation lifecycle: case eligibility -> persistent conversation ->
 * serialized turns -> durable reminder -> Ops escalation. Shared by the evaluator
 * routes and the ConversationActor alarm. D1 is the source of truth, including the
 * fenced turn lease (conversations.lease_owner / lease_expires_at / lease_fence); the
 * ConversationActor holds only the takeover epoch and the timer.
 *
 *  start:   NDR lookup + fresh shipment read (key supplied by the caller) ->
 *           credential stored encrypted under the EXPLICIT tenant (R4) ->
 *           case upsert (dedupe) -> evaluateEligibility (R1-R3) ->
 *           eligible:   opener via ConversationEngine, reminder scheduled;
 *           otherwise:  a non-outbound conversation (no message, no LLM, no write).
 *  turn:    D1 lease (fence) -> engine (privacy pipeline -> gateway -> policy ->
 *           ActionExecutor) -> takeover epoch re-checked -> ONE fenced D1 transaction:
 *           state transition + inbound/outbound messages + timeline + reminder
 *           cancellation, or nothing at all (409 TURN_SUPERSEDED) -> release.
 *  timer:   decideReminderTimer at fire time; suppression + fresh TMS eligibility
 *           re-check before the ONE reminder; conditional D1 claims make every
 *           step at-most-once; escalation to Ops after the configured delay.
 *
 * Logs carry ids and codes only (createLogger); message text, customer values and
 * the bearer key never reach a log line.
 */
import { LlmGateway } from "../../ai/gateway";
import { MockProvider } from "../../ai/mock-provider";
import type { LlmProvider } from "../../ai/provider";
import { CloudflareWorkersAIProvider, WORKERS_AI_DEFAULT_MODEL, type AiBinding } from "../../ai/workers-ai-provider";
import { addressFieldsFor } from "../chat/view";
import { ADDRESS_FIELDS, type ChatAddressRequest } from "../../shared/contracts/chat";
import { D1ContactPreferences, HELD_SQL } from "../db/d1-contact-preferences";
import { releaseTarget, SETTLED_SQL, SHIPMENT_RTO_SQL, SUPPRESSED_SQL, TAKEABLE_SQL, takeoverCheck } from "../console/takeover-rules";
import { safeToRepeat } from "../db/read-retry";
import { sanitizeDetail } from "../db/timeline";
import { evaluateEligibility, evaluateTurnEligibility, type EligibilityResult, type ShipmentEvidence } from "../../domain/cases/eligibility";
import { normalizeReasonCode } from "../../domain/cases/reason";
import { ConversationEngine, type EngineContext, type EngineState, type TurnResult } from "../../domain/conversation/engine";
import { scriptForLanguage, detectLanguage } from "../../domain/conversation/language";
import { T } from "../../domain/conversation/templates";
import type { TurnToken } from "../../domain/conversation/turn-lock";
import { ActionExecutor, outcomeEvent, type ExecuteResult } from "../../domain/ledger/executor";
import { sha256Hex } from "../../domain/ledger/idempotency";
import type { ActionRecord } from "../../domain/ledger/ledger";
import { createLogger, scrub, type Logger } from "../../domain/logging/logger";
import { contactIdentityHmac, normalizePhone } from "../../domain/optout/scope";
import { confirmationOf } from "../../domain/conversation/confirm";
import { liftedPreferences, readContactPreferences, type AskedWish } from "../../domain/policy/contact-preference";
import { isOptOutMessage, isStandaloneStop } from "../../domain/policy/stop";
import { decideReminderTimer, type ReminderState } from "../../domain/scheduler/reminder";
import type { Clock } from "../../domain/time/ist";
import type { BrandConfig } from "../../shared/contracts/brand";
import { LanguageSchema, type ConversationStateName, type Language, type ProtectedCustomer, type TenantKind } from "../../shared/contracts/domain";
import { ReasonCodeSchema, SLOTS, type TmsNdrEvent, type TmsShipment } from "../../shared/contracts/tms";
import type { TmsClient } from "../../tms/port";
import { loadActiveBrandConfig } from "../db/brand-config-repo";
import { GUARD_SQL, guardBinds, guardedUpdate, type CommitGuard, type SqlCondition } from "../db/commit-guard";
import { ConversationRepository, newConversationId, type ConversationLease, type ConversationRow, type TurnMetadata } from "../db/conversation-repo";
import { consentTarget, type ConsentTarget } from "../db/consent-target";
import { D1ActionLedger } from "../db/d1-action-ledger";
import { CONFIRMATION_OWED_SQL, D1SuppressionStore, OPT_OUT_COVERS_SQL } from "../db/d1-suppression-store";
import { outcomeNotRecorded, timelineStmt, type TimelineEntry } from "../db/timeline";
import { CredentialTenantConflictError } from "../db/tms-credential-store";
import { evalApiEnabled, type AppEnv } from "../env";
import { brandIdFor, caseIdFor, NdrIngestor, shipmentIdFor } from "../ingest/ndr-ingestor";
import { credentialStore, tmsClientForKey } from "../tms/client-factory";

// ---------------------------------------------------------------- deps and results

export interface ServiceDeps {
  clock: Clock;
  /** TMS transport override (tests: fake TMS). */
  fetch?: typeof fetch;
  /** Rate-gate / retry sleep override. */
  sleep?: (ms: number) => Promise<void>;
  /** LLM provider override (tests: spy). Default: LLM_PROVIDER (mock | cloudflare-workers-ai). */
  provider?: LlmProvider;
  /** Log sink override (tests capture lines to prove they are PII-free). */
  logSink?: (line: string) => void;
  /** false: timers are recorded on the actor without arming a DO alarm (fake-clock tests drive them). */
  armTimers?: boolean;
  /** How long a turn waits for the conversation lease before answering 409. */
  lockWaitMs?: number;
  /** Wall clock for the D1 turn lease (default Date.now), independent of the business clock. Tests move it to expire a lease. */
  wallClock?: Clock;
  /** Test seam: awaited after the turn's work and immediately before its fenced commit. */
  beforeCommit?: (conversationId: string) => Promise<void>;
}

export type ServiceError = { kind: "error"; status: 400 | 401 | 404 | 409 | 502 | 503; code: string; retryAfterSeconds?: number };
export type StartResult = { kind: "ok"; conversationId: string; messages: string[]; resumed: boolean; eligibility: EligibilityResult } | ServiceError;
export type TurnOutcome = { kind: "ok"; messages: string[] } | ServiceError;

/** Evaluator credentials expire (EV.4a): 7 days, extended when the key is supplied again. */
export const EVAL_CREDENTIAL_TTL_MS = 7 * 24 * 60 * 60_000;
export const TURN_LEASE_MS = 180_000;
export const TIMER_LEASE_MS = 60_000;
/** How often a reminder held back without a known end is looked at again. */
export const OPEN_HOLD_RECHECK_MS = 24 * 60 * 60_000;
export const DEFAULT_LOCK_WAIT_MS = 20_000;
export const MAX_MESSAGE_CHARS = 4_000;

const ACTIVE_STATES: ReadonlySet<ConversationStateName> = new Set(["opened", "awaiting_reply", "collecting_fields", "awaiting_confirmation", "executing"]);
/** Finished conversations the engine still answers (fixed handoff text; never the provider or an action). */
const TERMINAL_REPLY_STATES: ReadonlySet<ConversationStateName> = new Set(["escalated", "closed_polite", "verified_closed"]);
const ESCALATABLE_STATES: ReadonlySet<ConversationStateName> = new Set(["opened", "awaiting_reply", "collecting_fields", "awaiting_confirmation"]);
/** Over: a STOP here is stored and confirmed, and nothing else happens (owner decision B). */
const FINISHED_STATES: ReadonlySet<ConversationStateName> = new Set(["closed_polite", "verified_closed"]);
const NO_AGENT_STATES: ReadonlySet<ConversationStateName> = new Set(["ineligible", "needs_ops_review", "human_takeover"]);
const CLOSING_INELIGIBLE = new Set(["NDR_CLOSED", "SHIPMENT_RTO", "SHIPMENT_OPTED_OUT", "OPTED_OUT"]);

const err = (status: ServiceError["status"], code: string, retryAfterSeconds?: number): ServiceError =>
  retryAfterSeconds === undefined ? { kind: "error", status, code } : { kind: "error", status, code, retryAfterSeconds };

function providerFor(env: AppEnv, deps: ServiceDeps): LlmProvider | null {
  if (deps.provider) return deps.provider;
  if (env.LLM_PROVIDER === "mock") return new MockProvider();
  if (env.LLM_PROVIDER === "cloudflare-workers-ai" && env.AI) {
    return new CloudflareWorkersAIProvider({ ai: env.AI as AiBinding, model: env.LLM_MODEL || WORKERS_AI_DEFAULT_MODEL });
  }
  return null;
}

const wallNow = (deps: ServiceDeps): number => deps.wallClock?.now() ?? Date.now();

function logger(deps: ServiceDeps, sensitive: readonly string[] = []): Logger {
  return createLogger(deps.logSink, { sensitiveValues: sensitive, base: { component: "conversation" } });
}

function keys(env: AppEnv): { data: string; hmac: string } {
  return { data: env.DATA_ENCRYPTION_KEY ?? "", hmac: env.IDENTITY_HMAC_KEY ?? "" };
}

export function actorFor(env: AppEnv, conversationId: string) {
  return env.CONVERSATION_ACTOR.get(env.CONVERSATION_ACTOR.idFromName(conversationId));
}

/** Opaque, non-reversible reference for the model boundary (never the conversation id, which is a capability). */
async function modelRef(conversationId: string): Promise<string> {
  // Letters only: the fail-closed llm-guard rejects any 5+ digit run in a request, so a hex
  // reference would randomly block turns. 16 letters from a 16-symbol alphabet = 64 bits.
  const hex = (await sha256Hex(`model-ref:v1|${conversationId}`)).slice(0, 16);
  return `ref_${[...hex].map((ch) => String.fromCharCode(97 + parseInt(ch, 16))).join("")}`;
}

function customerOf(n: TmsNdrEvent): ProtectedCustomer {
  return { name: n.customer.name, phone: n.customer.phone, address: { line1: n.address.line1, landmark: n.address.landmark ?? null, city: n.address.city, pincode: n.address.pincode } };
}

function sensitiveOf(c: ProtectedCustomer | null, extra: readonly string[] = []): string[] {
  if (!c) return [...extra];
  return [c.name, ...c.name.split(/\s+/), c.phone, c.address.line1, c.address.landmark ?? "", c.address.pincode, ...extra].filter((v) => v.length >= 3);
}

function shipmentEvidence(r: Awaited<ReturnType<TmsClient["getShipment"]>>): { evidence: ShipmentEvidence; value: TmsShipment | null } {
  if (r.kind === "ok") return { evidence: { kind: "ok", status: r.value.status, optedOut: r.value.opted_out, nextAttempt: r.value.next_attempt }, value: r.value };
  if (r.kind === "not_found") return { evidence: { kind: "not_found" }, value: null };
  return { evidence: { kind: "unavailable" }, value: null };
}

/** Mirror of a fresh shipment read onto the local row. With `g`, only inside a committed fenced batch. */
function shipmentSyncStmt(db: D1Database, tenantId: string, shipmentId: string, s: TmsShipment, now: number, g?: CommitGuard): D1PreparedStatement {
  const slot = s.next_attempt && (SLOTS as readonly string[]).includes(s.next_attempt.slot) ? s.next_attempt.slot : null;
  return guardedUpdate(
    db,
    `UPDATE shipments SET status = ?, payment_mode = ?, opted_out = MAX(opted_out, ?), next_attempt_date = ?, next_attempt_slot = ?, last_read_at = ?, updated_at = ?,
       rto_verified_at = CASE WHEN ? = 'RTO_CONFIRMED' THEN COALESCE(rto_verified_at, ?) ELSE rto_verified_at END
     WHERE tenant_id = ? AND id = ?`,
    [s.status, s.payment_mode, s.opted_out ? 1 : 0, s.next_attempt?.date ?? null, slot, now, now, s.status, now, tenantId, shipmentId],
    g,
  );
}

function caseStatusFor(e: EligibilityResult): "in_progress" | "closed" | "needs_ops_review" {
  if (e.eligible) return "in_progress";
  if (e.disposition === "needs_ops_review") return "needs_ops_review";
  return CLOSING_INELIGIBLE.has(e.code) ? "closed" : "needs_ops_review";
}

function caseEligibilityStmt(db: D1Database, tenantId: string, caseId: string, e: EligibilityResult, now: number, g?: CommitGuard | SqlCondition): D1PreparedStatement {
  return guardedUpdate(
    db,
    "UPDATE ndr_cases SET eligibility = ?, eligibility_code = ?, eligibility_checked_at = ?, status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?",
    [e.eligible ? "eligible" : e.disposition, e.eligible ? null : e.code, now, caseStatusFor(e), now, tenantId, caseId],
    g,
  );
}

function turnMetadata(s: EngineState, confirmation: ConversationRow["confirmation_status"]): TurnMetadata {
  const pending = s.pending;
  return {
    state: s.status,
    language: s.language,
    script: scriptForLanguage(s.language),
    workflowStage: s.category,
    awaitingField: s.awaitingField,
    // Field NAMES and non-sensitive scheduling choices only; values live in state_ct.
    collectedFields: {
      line1: !!s.draftAddress.line1,
      landmark: !!s.draftAddress.landmark,
      pincode: !!s.draftAddress.pincode,
      day: s.partialReattempt?.dayRef ?? (pending?.actionType === "reattempt" ? String(pending.payload.date) : null),
      slot: s.partialReattempt?.slot ?? (pending?.actionType === "reattempt" ? String(pending.payload.slot) : null),
      pending_action: pending?.actionType ?? null,
    },
    confirmationStatus: confirmation,
  };
}

// ---------------------------------------------------------------- engine wiring

interface TurnContextRow {
  awb: string;
  brand_name: string;
  tenant_kind: TenantKind;
  shipment_status: string;
}

async function loadTurnContext(env: AppEnv, conv: ConversationRow): Promise<TurnContextRow | null> {
  return env.DB.prepare(
    `SELECT s.awb AS awb, b.name AS brand_name, t.kind AS tenant_kind, s.status AS shipment_status
     FROM shipments s JOIN brands b ON b.tenant_id = s.tenant_id AND b.id = s.brand_id JOIN tenants t ON t.id = s.tenant_id
     WHERE s.tenant_id = ? AND s.id = ?`,
  )
    .bind(conv.tenant_id, conv.shipment_id)
    .first<TurnContextRow>();
}

/** `refuseWrite`: see ActionExecutor. */
function buildEngine(env: AppEnv, deps: ServiceDeps, client: TmsClient, config: BrandConfig, provider: LlmProvider, refuseWrite?: () => Promise<string | null>): ConversationEngine {
  const ledger = new D1ActionLedger(env.DB, keys(env).data);
  return new ConversationEngine({
    gateway: new LlmGateway(provider),
    executor: new ActionExecutor(client, ledger, deps.clock, refuseWrite),
    tms: client,
    suppression: new D1SuppressionStore(env.DB, deps.clock),
    clock: deps.clock,
    config,
  });
}

// ---------------------------------------------------------------- turn eligibility gate

/**
 * Fresh eligibility before every customer message of an in-progress conversation:
 * fresh NDR lookup + fresh shipment read through the existing TMS adapter, then the
 * deterministic evaluateTurnEligibility. "unknown" (TMS unavailable / rate-limited /
 * rejected) is kept distinct from any decision: it closes nothing and the caller answers
 * with the existing retryable error contract.
 */
type TurnGate =
  | { kind: "decided"; result: EligibilityResult; ndrStatus: "open" | "closed" | null; shipment: TmsShipment | null }
  | { kind: "unknown"; error: ServiceError; reason: string };

function unknownFrom(r: { kind: "rejected"; status: number } | { kind: "rate_limited"; retryAfterSeconds: number } | { kind: "error" }, what: string): TurnGate {
  if (r.kind === "rate_limited") return { kind: "unknown", error: err(503, "TMS_RATE_LIMITED", r.retryAfterSeconds), reason: `${what}_rate_limited` };
  if (r.kind === "rejected") {
    // The conversation's stored key was refused: never fall back to another key.
    const e = r.status === 401 || r.status === 403 ? err(503, "CREDENTIAL_UNAVAILABLE") : err(502, "TMS_REJECTED");
    return { kind: "unknown", error: e, reason: `${what}_rejected` };
  }
  return { kind: "unknown", error: err(503, "TMS_UNAVAILABLE", 30), reason: `${what}_unavailable` };
}

/**
 * Fresh NDR lookup + shipment read, evaluated by `evaluateTurnEligibility`. Used both at the start
 * of a turn and (D3-12) immediately before a reply is committed; both reads are always made, so an
 * NDR that still reads open with an RTO-confirmed shipment is caught as NDR_SHIPMENT_CONFLICT.
 */
async function turnEligibility(env: AppEnv, client: TmsClient, conv: ConversationRow, awb: string, config: BrandConfig): Promise<TurnGate> {
  const look = await client.lookupNdr(awb);
  if (look.kind === "rejected" || look.kind === "rate_limited" || look.kind === "error") return unknownFrom(look, "ndr");
  const sr = await client.getShipment(awb);
  if (sr.kind === "rejected" || sr.kind === "rate_limited" || sr.kind === "error") return unknownFrom(sr, "shipment");
  const sh = shipmentEvidence(sr);
  const found = look.kind === "ok" && look.value !== null ? look.value : null;
  const local = await env.DB.prepare("SELECT tms_status FROM ndr_cases WHERE tenant_id = ? AND id = ?").bind(conv.tenant_id, conv.case_id).first<{ tms_status: "open" | "closed" | null }>();
  const ledger = await new D1ActionLedger(env.DB, keys(env).data).localState(conv.tenant_id, conv.shipment_id);
  const result = evaluateTurnEligibility({
    awb,
    ndr: { awb: found ? found.ndr.awb : awb, reason: normalizeReasonCode(conv.reason_code), status: found ? found.status : null, localStatus: local?.tms_status ?? null },
    shipment: sh.evidence,
    contact: { usable: conv.contact_hmac !== null },
    // Suppression (STOP / opt-out) stays with the engine, which records it as the opted_out state.
    suppressed: false,
    local: { verifiedRto: ledger.verifiedRto, verifiedOptOut: ledger.verifiedOptOut },
    brand: config,
  });
  return { kind: "decided", result, ndrStatus: found ? found.status : null, shipment: sh.value };
}

// ---------------------------------------------------------------- reminder scheduling

async function armOrRecord(env: AppEnv, deps: ServiceDeps, tenantId: string, conversationId: string, kind: "reminder" | "escalation", dueAt: number): Promise<void> {
  try {
    await actorFor(env, conversationId).scheduleTimer(kind, dueAt, { tenantId, conversationId }, { arm: deps.armTimers !== false });
  } catch (e) {
    // D1 holds the job; the cron sweep re-arms it (alarm recovery).
    logger(deps).warn("timer_schedule_failed", { conversation_id: conversationId, error: e instanceof Error ? e.name : "unknown" });
  }
}

// ================================================================ start

/** Opted out, or asked not to be messaged for now: nothing is sent first, not even an opener once more. */
async function quiet(db: D1Database, conv: ConversationRow, now: number): Promise<boolean> {
  return (await db.prepare(`SELECT 1 AS hit FROM conversations WHERE tenant_id = ? AND id = ? AND (${SUPPRESSED_SQL} OR ${HELD_SQL})`).bind(conv.tenant_id, conv.id, now).first()) !== null;
}

export interface StartInput {
  tenantId: string;
  tenantKind: TenantKind;
  apiKey: string;
  awb: string;
  channel: "eval" | "chat";
  /** Refuse (before anything is stored) when the TMS now reports another NDR for this AWB. */
  expectCaseId?: string;
}

export async function startConversation(env: AppEnv, deps: ServiceDeps, input: StartInput): Promise<StartResult> {
  const now = deps.clock.now();
  const log = logger(deps, [input.apiKey]);
  const provider = providerFor(env, deps);
  if (!provider) return err(503, "PROVIDER_UNAVAILABLE");
  const { tenantId, awb } = input;

  // 1. Read the AWB's NDR with the SUPPLIED key (also proves the key works before it is stored).
  const client = await tmsClientForKey(env, input.apiKey, "interactive", deps);
  const look = await client.lookupNdr(awb);
  if (look.kind !== "ok") {
    log.warn("start_ndr_lookup_failed", { outcome: look.kind, code: "code" in look ? look.code : null });
    if (look.kind === "rejected") return look.status === 401 || look.status === 403 ? err(401, "TMS_UNAUTHORIZED") : err(502, "TMS_REJECTED");
    if (look.kind === "not_found") return err(404, "NDR_NOT_FOUND");
    if (look.kind === "rate_limited") return err(503, "TMS_RATE_LIMITED", look.retryAfterSeconds);
    return err(503, "TMS_UNAVAILABLE", 30);
  }
  if (look.value === null) return err(404, "NDR_NOT_FOUND");
  const ndr = look.value.ndr;
  const caseId = await caseIdFor(input.tenantId, ndr.ndr_id);
  if (input.expectCaseId !== undefined && input.expectCaseId !== caseId) return err(409, "CASE_SUPERSEDED");

  // 2. Explicit tenant association of the key (encrypted; fingerprint is internal).
  let credentialId: string;
  try {
    const put = await credentialStore(env).put(tenantId, input.apiKey, now, {
      activate: true,
      expiresAt: input.tenantKind === "evaluator" ? now + EVAL_CREDENTIAL_TTL_MS : null,
    });
    credentialId = put.id;
  } catch (e) {
    if (e instanceof CredentialTenantConflictError) return err(409, "CREDENTIAL_TENANT_CONFLICT");
    throw e;
  }

  // 3. Case upsert through the same deduping ingestion path as the poller/webhooks.
  const shipmentId = await shipmentIdFor(tenantId, ndr.awb);
  const brandId = await brandIdFor(tenantId, ndr.brand);
  const before = await env.DB.prepare("SELECT tms_status FROM ndr_cases WHERE tenant_id = ? AND id = ?").bind(tenantId, caseId).first<{ tms_status: "open" | "closed" | null }>();
  const ingestor = new NdrIngestor(env.DB, { dataKeyB64: keys(env).data, identityHmacKeyB64: keys(env).hmac });
  await ingestor.ingest(tenantId, [ndr], input.channel === "eval" ? "eval" : "lookup", look.value.status, now);
  const lookupStatus = look.value.status;
  if (before && lookupStatus !== null && (before.tms_status === null || lookupStatus === "closed")) {
    await env.DB.prepare("UPDATE ndr_cases SET tms_status = ?, tms_status_observed_at = ?, updated_at = ? WHERE tenant_id = ? AND id = ?").bind(lookupStatus, now, now, tenantId, caseId).run();
  }

  const repo = new ConversationRepository(env.DB, keys(env).data);

  // 4. Resume: a case has at most one live conversation; starting again never duplicates outreach.
  const existing = await repo.latestForCase(tenantId, caseId);
  if (existing) {
    let messages: string[] = [];
    // R1: a case the TMS now reports closed gets nothing, not even the stored opener.
    if (ACTIVE_STATES.has(existing.state) && existing.last_inbound_at === null && lookupStatus !== "closed" && !(await quiet(env.DB, existing, now))) {
      messages = (await repo.listMessages(tenantId, existing.id)).filter((m) => m.direction === "outbound").map((m) => m.text);
    }
    log.info("conversation_resumed", { conversation_id: existing.id, state: existing.state });
    return { kind: "ok", conversationId: existing.id, messages, resumed: true, eligibility: existing.eligibility_code ? { eligible: false, disposition: existing.state === "needs_ops_review" ? "needs_ops_review" : "ineligible", code: existing.eligibility_code as never } : { eligible: true } };
  }

  // 5. Fresh shipment snapshot (R1) and the local evidence.
  const sh = shipmentEvidence(await client.getShipment(awb));
  if (sh.value) await shipmentSyncStmt(env.DB, tenantId, shipmentId, sh.value, now).run();
  const phone = normalizePhone(ndr.customer.phone);
  const contactHmac = phone ? await contactIdentityHmac(keys(env).hmac, tenantId, brandId, phone) : null;
  const suppression = new D1SuppressionStore(env.DB, deps.clock);
  // Without a phone too: an opt-out can be on the shipment.
  const suppressed = await suppression.isSuppressed({ tenantId, brandId, contactHmac: contactHmac ?? "", shipmentId });
  // An opener is a message we send first: not during a hold. Nothing is stored, so it can be started later.
  const contactNow = await new D1ContactPreferences(env.DB).current({ tenantId, brandId, contactHmac: contactHmac ?? "", shipmentId }, now);
  if (!suppressed && contactNow.held) return err(409, "CONTACT_HOLD");
  const ledger = new D1ActionLedger(env.DB, keys(env).data);
  const local = await ledger.localState(tenantId, shipmentId);
  const config = await loadActiveBrandConfig(env.DB, tenantId, brandId);
  const reason = normalizeReasonCode(ndr.reason_code);
  const eligibility = evaluateEligibility({
    awb,
    ndr: { awb: ndr.awb, reason, status: lookupStatus, localStatus: before?.tms_status ?? null },
    shipment: sh.evidence,
    contact: { usable: contactHmac !== null },
    suppressed,
    local: { verifiedRto: local.verifiedRto, verifiedOptOut: local.verifiedOptOut },
    brand: config,
  });

  const conversationId = newConversationId();
  const prefLang = LanguageSchema.safeParse(ndr.customer.preferred_language);
  const language: Language = prefLang.success && config.supportedLanguages.includes(prefLang.data) ? prefLang.data : "en";
  const tl = (eventType: TimelineEntry["eventType"], actor: TimelineEntry["actor"], detail: TimelineEntry["detail"] = {}): D1PreparedStatement =>
    timelineStmt(env.DB, { tenantId, shipmentId, caseId, conversationId, eventType, actor, detail, at: now });

  // 6a. Not eligible: a NON-OUTBOUND conversation. No message, no LLM, no write.
  if (!eligibility.eligible) {
    const state: ConversationStateName = eligibility.disposition;
    await env.DB.batch([
      caseEligibilityStmt(env.DB, tenantId, caseId, eligibility, now),
      repo.insertStmt({
        id: conversationId, tenant_id: tenantId, case_id: caseId, shipment_id: shipmentId, channel: input.channel, state, language, script: scriptForLanguage(language),
        state_ct: null, customer_ct: null, brand_id: brandId, credential_id: credentialId, contact_hmac: contactHmac, reason_code: reason.code,
        eligibility_code: eligibility.code, workflow_stage: "none", awaiting_field: null, collected_fields_json: "{}", confirmation_status: "none",
        last_inbound_at: null, last_outbound_at: null, created_at: now, updated_at: now,
      }),
      eligibility.disposition === "needs_ops_review"
        ? tl("escalated_to_ops", "system", { stage: "eligibility", code: eligibility.code })
        : tl("policy_denied", "system", { stage: "eligibility", code: eligibility.code, outreach: false }),
    ]);
    log.info("conversation_not_started", { conversation_id: conversationId, disposition: eligibility.disposition, code: eligibility.code });
    return { kind: "ok", conversationId, messages: [], resumed: false, eligibility };
  }

  // 6b. Eligible: opener through the engine (privacy boundary and suppression apply as for every turn).
  const customer = customerOf(ndr);
  const engine = buildEngine(env, deps, client, config, provider);
  const ctx: EngineContext = {
    conversationRef: await modelRef(conversationId),
    tenantId,
    tenantKind: input.tenantKind,
    evalApiEnabled: evalApiEnabled(env),
    brandId,
    brandName: ndr.brand,
    shipmentId,
    awb,
    caseId,
    reasonCode: ReasonCodeSchema.parse(reason.code),
    customer,
    contactHmac: contactHmac!,
    preferredLanguage: language,
  };
  const opened = await engine.open(ctx);
  const meta = turnMetadata(opened.state, "none");
  const reminderDue = now + config.reminderDelayMinutes * 60_000;
  const started: SqlCondition = { sql: "EXISTS (SELECT 1 FROM conversations WHERE tenant_id = ? AND id = ?)", binds: [tenantId, conversationId] };
  const stmts: D1PreparedStatement[] = [
    repo.insertStmt({
      id: conversationId, tenant_id: tenantId, case_id: caseId, shipment_id: shipmentId, channel: input.channel, state: opened.state.status,
      language: meta.language, script: meta.script, state_ct: await repo.encryptState(tenantId, conversationId, opened.state),
      customer_ct: await repo.encryptCustomer(tenantId, conversationId, customer), brand_id: brandId, credential_id: credentialId,
      contact_hmac: contactHmac, reason_code: reason.code, eligibility_code: null, workflow_stage: meta.workflowStage, awaiting_field: null,
      collected_fields_json: JSON.stringify(meta.collectedFields), confirmation_status: "none", reminder_status: opened.messages.length ? "scheduled" : "none",
      last_inbound_at: null, last_outbound_at: opened.messages.length ? now : null, created_at: now, updated_at: now,
    }),
    // A hold that lands after the check above wins inside the transaction: the chat is not started at all,
    // and every statement below depends on its row. (With an opt-out as well, the opt-out decides.)
    env.DB.prepare(`DELETE FROM conversations WHERE tenant_id = ? AND id = ? AND ? AND ${HELD_SQL} AND NOT ${SUPPRESSED_SQL}`).bind(tenantId, conversationId, opened.messages.length ? 1 : 0, now),
    caseEligibilityStmt(env.DB, tenantId, caseId, eligibility, now, started),
    timelineStmt(env.DB, { tenantId, shipmentId, caseId, conversationId, eventType: "conversation_started", actor: "agent", detail: { channel: input.channel, language, reason_code: reason.code }, at: now }, started),
  ];
  // An opt-out that lands after the checks above wins inside the transaction: the chat then starts ended.
  const live = { sql: `EXISTS (SELECT 1 FROM conversations WHERE tenant_id = ? AND id = ? AND NOT ${SUPPRESSED_SQL})`, binds: [tenantId, conversationId] };
  const tlIfLive = (eventType: TimelineEntry["eventType"], actor: TimelineEntry["actor"], detail: TimelineEntry["detail"]) =>
    timelineStmt(env.DB, { tenantId, shipmentId, caseId, conversationId, eventType, actor, detail, at: now }, live);
  for (const text of opened.messages) {
    const m = await repo.messageStmt(tenantId, conversationId, { direction: "outbound", sender: "agent", text, masked: null, language, at: now }, undefined, live);
    stmts.push(m.stmt, tlIfLive("message_outbound", "agent", { message_id: m.id, kind: "opener" }));
  }
  if (opened.messages.length) {
    stmts.push(
      env.DB.prepare(`INSERT OR IGNORE INTO reminder_jobs (id, tenant_id, conversation_id, kind, due_at, status, created_at, updated_at) SELECT ?, ?, ?, 'reminder', ?, 'scheduled', ?, ? WHERE ${live.sql}`).bind(
        `rj_${conversationId}_reminder`, tenantId, conversationId, reminderDue, now, now, ...live.binds,
      ),
      tlIfLive("reminder_scheduled", "system", { due_at: reminderDue, delay_minutes: config.reminderDelayMinutes }),
    );
  }
  // An opt-out may also land before the opener is written, which then has no messages: the case ends all the same.
  stmts.push(
    env.DB.prepare(`UPDATE ndr_cases SET status = 'closed', outcome = 'opt_out' WHERE tenant_id = ? AND id = ? AND ${started.sql} AND NOT ${live.sql}`).bind(tenantId, caseId, ...started.binds, ...live.binds),
    // Last: it decides nothing for the statements above.
    env.DB.prepare(`UPDATE conversations SET state = 'opted_out', reminder_status = 'none', last_outbound_at = NULL WHERE tenant_id = ? AND id = ? AND ${SUPPRESSED_SQL}`).bind(tenantId, conversationId),
  );
  let sent = opened.messages.length > 0;
  try {
    const done = await env.DB.batch(stmts);
    if ((done[1]?.meta.changes ?? 0) > 0) {
      log.info("conversation_held", { conversation_id: conversationId });
      return err(409, "CONTACT_HOLD");
    }
    if (sent && (done.at(-1)?.meta.changes ?? 0) > 0) sent = false;
  } catch (e) {
    // Lost a race with a concurrent start for the same case: resume the winner (no second opener).
    if (/UNIQUE/i.test(e instanceof Error ? `${e.message} ${String((e as { cause?: unknown }).cause ?? "")}` : "")) {
      const winner = await repo.latestForCase(tenantId, caseId);
      if (winner) return { kind: "ok", conversationId: winner.id, messages: [], resumed: true, eligibility };
    }
    throw e;
  }
  const messages = sent ? opened.messages : [];
  if (sent) await armOrRecord(env, deps, tenantId, conversationId, "reminder", reminderDue);
  log.info("conversation_started", { conversation_id: conversationId, language, reason_code: reason.code, outbound_count: messages.length });
  return { kind: "ok", conversationId, messages, resumed: false, eligibility };
}

// ================================================================ turn

/**
 * Takes the conversation's D1 turn lease (fenced; see commit-guard.ts), waiting up to
 * `waitMs` for a concurrent owner to finish. D1 is the correctness mechanism; nothing
 * here relies on process-local state.
 */
async function acquireLease(repo: ConversationRepository, deps: ServiceDeps, tenantId: string, conversationId: string, owner: string, ttlMs: number, waitMs: number): Promise<ConversationLease | null> {
  const deadline = Date.now() + waitMs;
  // That the customer wrote is known at once, and again when the wait ends: the running turn, or recovery of
  // one that died, may be about to act on an older message.
  for (let first = true; ; first = false) {
    const l = await repo.acquireLease(tenantId, conversationId, owner, wallNow(deps), ttlMs, deps.clock.now());
    if (l) return l;
    const over = Date.now() >= deadline;
    if (first || over) await repo.customerWrote(tenantId, conversationId, deps.clock.now());
    if (over) return null;
    await new Promise((res) => setTimeout(res, 20 + Math.floor(Math.random() * 40)));
  }
}

/** What one turn is about: a customer's message, or the structured address form. */
interface TurnInput {
  text: string;
  /** The readback (conversation version) the customer was looking at; a yes / no to an older one is refused. */
  readback?: number | undefined;
  form?: ChatAddressRequest;
}

/** The exact STOP, or its natural-language equivalent. Form values are address data, never a command. */
const isOptOut = (input: TurnInput, conv: ConversationRow) => !input.form && isOptOutMessage(input.text, { addressField: inAddressField(conv) });
/** The message answers a question about the address, as the engine sees it. */
const inAddressField = (conv: ConversationRow) => conv.state === "collecting_fields" && conv.awaiting_field !== null;

export function handleMessage(env: AppEnv, deps: ServiceDeps, tenantId: string, conversationId: string, text: string, readback?: number): Promise<TurnOutcome> {
  return leasedTurn(env, deps, tenantId, conversationId, { text, readback }, providerFor(env, deps));
}

/**
 * The address form as ONE turn under the turn lease. No value reaches the gateway or a model, so it
 * needs no provider. Nothing is recorded if the conversation no longer takes these fields.
 */
export function submitStructuredAddress(env: AppEnv, deps: ServiceDeps, tenantId: string, conversationId: string, fields: ChatAddressRequest): Promise<TurnOutcome> {
  const text = ADDRESS_FIELDS.map((f) => fields[f]).filter(Boolean).join(", ");
  return leasedTurn(env, deps, tenantId, conversationId, { text, form: fields }, new MockProvider());
}

async function leasedTurn(env: AppEnv, deps: ServiceDeps, tenantId: string, conversationId: string, input: TurnInput, provider: LlmProvider | null): Promise<TurnOutcome> {
  const repo = new ConversationRepository(env.DB, keys(env).data);
  const first = await repo.get(tenantId, conversationId);
  if (!first) return err(404, "CONVERSATION_NOT_FOUND"); // tenant-scoped: another tenant's id is "not found"
  const log = logger(deps);
  // Known at once, whatever becomes of the message: recovery must not complete an older write over it.
  // A STOP goes on even if this fails.
  await repo.customerWrote(tenantId, conversationId, deps.clock.now()).catch((e: unknown) => {
    if (!isOptOut(input, first)) throw e;
  });
  // An opt-out is recorded before anything that can wait or fail (the lease of a running turn, the TMS,
  // the provider), so a write or a reply already on its way sees it.
  // If it cannot be recorded nothing else happens: no confirmation, no TMS call, and the customer is told to resend.
  const recordStop = async (): Promise<Stop | null> => {
    try {
      const target = await consentTarget(env, tenantId, first.shipment_id, first.contact_hmac);
      if (target) await new D1SuppressionStore(env.DB, deps.clock).record({ ...target, source: isStandaloneStop(input.text) ? "stop_command" : "natural_language" });
      return target && { target, earlier: false };
    } catch (e) {
      log.error("opt_out_not_recorded", { conversation_id: conversationId, error: e instanceof Error ? e.name : "unknown" });
      return null;
    }
  };
  let stop: Stop | null = null;
  if (isOptOut(input, first)) {
    stop = await recordStop();
    if (!stop) return err(503, "OPT_OUT_NOT_RECORDED", 5);
  }
  /** The turn cannot run, but what the customer asked for is kept. Never a lift: that needs the whole turn. */
  const keepWishes = async () => {
    if (!stop && !input.form) await storeWishes(env, deps, first, input.text, null, false).catch((e: unknown) => log.error("contact_preference_not_recorded", { conversation_id: conversationId, error: e instanceof Error ? e.name : "unknown" }));
  };
  // An opt-out never reaches the provider, so it needs none.
  const llm = provider ?? (stop ? new MockProvider() : null);
  if (!llm) {
    await keepWishes();
    return err(503, "PROVIDER_UNAVAILABLE");
  }

  for (let attempt = 1; ; attempt++) {
    const lease = await acquireLease(repo, deps, tenantId, conversationId, `turn_${crypto.randomUUID()}`, TURN_LEASE_MS, deps.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS);
    if (!lease) {
      await keepWishes();
      return err(409, stop ? "OPT_OUT_SAVED" : "CONVERSATION_BUSY");
    }
    let out: TurnOutcome;
    try {
      // Takeover epoch token (DO): null while a human has the conversation.
      const token = await agentToken(env, deps, repo, tenantId, conversationId);
      const conv = (await repo.get(tenantId, conversationId))!; // under the lease; conv.version is the fence's expected version
      // The turn before this one may have ended the address question that made "stop" part of an address.
      if (!stop && isOptOut(input, conv)) {
        stop = await recordStop();
        if (!stop) return err(503, "OPT_OUT_NOT_RECORDED", 5);
      }
      stop ??= await owedStop(env, conv);
      out = await runTurn(env, deps, repo, conv, input, lease, token, llm, stop);
    } finally {
      await repo.releaseLease(lease).catch(() => undefined);
    }
    // A STOP means the same whatever moved the conversation on, and a superseded turn stored nothing: run it again.
    if (!stop || out.kind !== "error" || out.code !== "TURN_SUPERSEDED") return out;
    // The opt-out stands; only its confirmation is still owed, and the next message gets it.
    if (attempt >= 3) return err(409, "OPT_OUT_SAVED");
  }
}

/**
 * D1 decides who holds a conversation. If it is not taken over but the actor still is (a release
 * that did not reach the actor), free the actor so the agent is not silenced.
 */
async function agentToken(env: AppEnv, deps: ServiceDeps, repo: ConversationRepository, tenantId: string, conversationId: string): Promise<TurnToken | null> {
  const stub = actorFor(env, conversationId);
  const token = await stub.beginAgentTurn();
  if (token !== null || (await repo.get(tenantId, conversationId))!.state === "human_takeover") return token;
  const holder = (await stub.lockState()).takeover?.operatorId;
  if (holder) await stub.release(holder);
  logger(deps).warn("actor_hold_released", { conversation_id: conversationId });
  return stub.beginAgentTurn();
}

/** An opt-out this turn has to honour and confirm. `earlier`: from a message whose own turn could not. */
interface Stop {
  target: ConsentTarget;
  earlier: boolean;
}

/**
 * A stored STOP whose confirmation is still owed: the customer's next message, whatever it says, is handled as
 * that STOP. One that lands during this turn is waiting for its own turn, and is answered there.
 */
async function owedStop(env: AppEnv, conv: ConversationRow): Promise<Stop | null> {
  const owed = await env.DB.prepare(`SELECT 1 AS hit FROM conversations WHERE tenant_id = ? AND id = ? AND ${CONFIRMATION_OWED_SQL}`).bind(conv.tenant_id, conv.id).first();
  const target = owed ? await consentTarget(env, conv.tenant_id, conv.shipment_id, conv.contact_hmac) : null;
  return target && { target, earlier: true };
}

/** Stores the wishes in a message and, with `lift`, ends those it takes back. */
async function storeWishes(env: AppEnv, deps: ServiceDeps, conv: ConversationRow, text: string, asked: AskedWish | null, lift: boolean): Promise<void> {
  const now = deps.clock.now();
  const log = logger(deps);
  // The address field is judged as the engine judges it, so that what is acknowledged is what is stored.
  const wishes = readContactPreferences(text, now, { addressField: inAddressField(conv), asked });
  // Only an explicit change ("you can message me now") or its time ends a wish; an ordinary message does not.
  const lifted = lift ? liftedPreferences(text) : [];
  if (!wishes && lifted.length === 0) return;
  const target = await consentTarget(env, conv.tenant_id, conv.shipment_id, conv.contact_hmac);
  const store = new D1ContactPreferences(env.DB);
  if (target && lifted.length > 0) await store.lift(target, lifted, now);
  for (const kind of lifted) log.info("contact_preference_lifted", { conversation_id: conv.id, kind });
  // Recorded after: "you can call me now, but don't message me until 5 pm" lifts one and sets the other.
  for (const p of wishes?.preferences ?? []) {
    if (target) await store.record(target, p, now);
    log.info("contact_preference_recorded", { conversation_id: conv.id, kind: p.kind, scope: target?.scope ?? null });
  }
}

/**
 * Owner decision 8. A person still works on this shipment: an operator holds a chat, or one of its cases or
 * chats waits for Ops. The TMS then hears of an opt-out even though the delivery case is closed.
 */
async function opsActive(db: D1Database, conv: ConversationRow): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM ndr_cases WHERE tenant_id = ?1 AND shipment_id = ?2 AND status IN ('needs_ops_review', 'escalated'))
         OR EXISTS (SELECT 1 FROM conversations WHERE tenant_id = ?1 AND shipment_id = ?2 AND state IN ('human_takeover', 'needs_ops_review', 'escalated')) AS active`,
    )
    .bind(conv.tenant_id, conv.shipment_id)
    .first<{ active: number }>();
  return !!row?.active;
}

async function runTurn(
  env: AppEnv,
  deps: ServiceDeps,
  repo: ConversationRepository,
  conv: ConversationRow,
  input: TurnInput,
  lease: ConversationLease,
  token: TurnToken | null,
  provider: LlmProvider,
  /** Already recorded by leasedTurn. */
  stop: Stop | null,
): Promise<TurnOutcome> {
  // When the turn began: later messages, and only those, are later than anything it does.
  const now = lease.wroteAt ?? deps.clock.now();
  const { tenant_id: tenantId, id: conversationId } = conv;
  const { text, form } = input;
  if (form && !stop) {
    // Checked under the lease: a turn that ran first may have moved the conversation on.
    const needed = addressFieldsFor(conv);
    if (needed.length === 0 || token === null) return err(409, "ADDRESS_NOT_EXPECTED");
    if (needed.some((f) => !form[f])) return err(409, "TURN_SUPERSEDED");
  }
  if (!stop && input.readback !== undefined && input.readback !== conv.version && confirmationOf(text) !== null) return err(409, "TURN_SUPERSEDED");
  const customer = await repo.decryptCustomer(conv);
  const log = logger(deps, sensitiveOf(customer));
  /** Our own question about a preference can only be answered to us, not to an operator. */
  const agentAnswers = token !== null && !NO_AGENT_STATES.has(conv.state) && conv.state !== "opted_out";
  const prev = stop || !agentAnswers ? null : await repo.decryptState(conv);
  // Kept whatever the conversation's state (a takeover included) and whether or not the TMS answers.
  if (!form && !stop) await storeWishes(env, deps, conv, text, prev?.asked ?? null, true);
  const tl = (eventType: TimelineEntry["eventType"], actor: TimelineEntry["actor"], detail: TimelineEntry["detail"], g: CommitGuard | SqlCondition): D1PreparedStatement =>
    timelineStmt(env.DB, { tenantId, shipmentId: conv.shipment_id, caseId: conv.case_id, conversationId, eventType, actor, detail, at: now }, g);

  /**
   * The ONLY write path of a turn: one D1 batch (a transaction). Statement 0 is the fenced
   * head (state transition + last_inbound_at + reminder cancelled, only while this owner
   * holds an unexpired lease with its fence and the version is unchanged); the inbound
   * message, its timeline event, the job cancellation and everything `rest` adds are
   * guarded on that head having applied. A stale turn therefore writes nothing at all.
   */
  const commit = async (
    head: (wall: number) => { stmt: D1PreparedStatement; guard: CommitGuard },
    rest: (g: CommitGuard) => Promise<D1PreparedStatement[]>,
  ): Promise<boolean> => {
    await deps.beforeCommit?.(conversationId);
    const h = head(wallNow(deps));
    const g = h.guard;
    const inbound = await repo.messageStmt(tenantId, conversationId, { direction: "inbound", sender: "customer", text, masked: null, language: detectLanguage(text), at: now }, g);
    const results = await env.DB.batch([
      h.stmt,
      inbound.stmt,
      tl("message_inbound", "customer", { message_id: inbound.id }, g),
      guardedUpdate(env.DB, "UPDATE reminder_jobs SET status = 'cancelled', updated_at = ? WHERE tenant_id = ? AND conversation_id = ? AND status = 'scheduled'", [now, tenantId, conversationId], g),
      ...(await rest(g)),
    ]);
    if ((results[0]?.meta.changes ?? 0) === 0) {
      log.warn("turn_superseded", { conversation_id: conversationId, fence: lease.fence });
      return false;
    }
    if ((results[3]?.meta.changes ?? 0) > 0) await actorFor(env, conversationId).cancelTimer().catch(() => undefined);
    return true;
  };
  /** What this turn's ActionExecutor call did. It stands even if the turn itself is refused. */
  let acted: { ex: ExecuteResult; payload: Record<string, unknown> } | null = null;
  /** Nothing of this turn is stored except the real outcome of a write it made. */
  const recordActed = async (stage: "superseded_turn" | "eligibility_unknown"): Promise<void> => {
    if (!acted?.ex.actionId || acted.ex.outcome === "noop") return;
    const { ex, payload } = acted;
    await env.DB.batch(outcomeStmts(env.DB, { id: ex.actionId!, tenantId, shipmentId: conv.shipment_id, caseId: conv.case_id, actionType: ex.actionType, payload }, ex, now, stage));
  };
  /** The conversation moved on. */
  const superseded = async (): Promise<ServiceError> => {
    await recordActed("superseded_turn");
    return err(409, "TURN_SUPERSEDED");
  };
  const inboundOnly = (wall: number) => repo.inboundOnlyHead(conv, lease, wall, now);
  const none = async () => [];

  /** Timeline (and, when verified, the local shipment mirror) for one ActionExecutor result of this turn. */
  const actionStmts = (ex: ExecuteResult, confirmed: Record<string, unknown> | null, g: CommitGuard): D1PreparedStatement[] => {
    const once = ex.actionId ? outcomeNotRecorded({ id: ex.actionId, tenantId, shipmentId: conv.shipment_id }, ex.unresolved) : null;
    const s = [tl(outcomeEvent(ex), "system", { action_id: ex.actionId ?? null, action_type: ex.actionType, outcome: ex.outcome, code: ex.code ?? null, reconciled: ex.reconciled ?? false }, once ? { sql: `${GUARD_SQL} AND ${once.sql}`, binds: [...guardBinds(g), ...once.binds] } : g)];
    if (ex.outcome === "verified") s.push(...verifiedShipmentSync(env.DB, tenantId, conv.shipment_id, ex.actionType, confirmed, now, g));
    return s;
  };

  /**
   * D3-11: a STOP (or its natural-language equivalent) is honoured whatever the case's eligibility or the
   * conversation's state. The local suppression was recorded before the turn (leasedTurn), in the
   * scope of `stop`; this adds the TMS opt-out through the
   * ActionExecutor, which is idempotent: a verified or unresolved opt-out is a no-op without a
   * TMS call, a failed or deferred one is retried by the next STOP. Never the provider
   * or a recovery action. Returns the statements the turn's fenced commit adds.
   */
  const stopSource = stop?.earlier ? "earlier_message" : isStandaloneStop(text) ? "opt_out_command" : "opt_out_natural_language";
  const applyStop = async (client: TmsClient | null, awb: string | null) => {
    const scope = stop!.target.scope;
    const ex =
      client && awb
        ? await new ActionExecutor(client, new D1ActionLedger(env.DB, keys(env).data), deps.clock).execute({
            tenantId,
            shipmentId: conv.shipment_id,
            awb,
            caseId: conv.case_id,
            actionType: "opt_out",
            payload: {},
            createdBy: "agent",
            requestedAt: now,
          })
        : null;
    if (ex) acted = { ex, payload: {} };
    const recorded = await env.DB.prepare("SELECT 1 AS hit FROM shipment_timeline WHERE tenant_id = ? AND conversation_id = ? AND event_type = 'opt_out_recorded' LIMIT 1")
      .bind(tenantId, conversationId)
      .first();
    log.info("turn_stop_honoured", { conversation_id: conversationId, state: conv.state, scope, opt_out_outcome: ex?.outcome ?? null, opt_out_code: ex?.code ?? null });
    return async (g: CommitGuard): Promise<D1PreparedStatement[]> => [
      ...(recorded ? [] : [tl("opt_out_recorded", "customer", { scope, source: stopSource }, g)]),
      ...(ex && ex.outcome !== "noop" ? actionStmts(ex, null, g) : []),
    ];
  };

  /**
   * Commits a turn that gets no reply, except the one confirmation of a STOP. Whether that is still owed is
   * decided inside the transaction from customer_opt_outs.confirmed_at, never from this request: a STOP that
   * waited for a running turn, was sent twice, or came during a TMS outage is confirmed exactly once. If its
   * own turn never got that far, the customer's next message, whatever it says, brings the confirmation.
   */
  const commitSilent = async (head: Parameters<typeof commit>[0], rest: (g: CommitGuard) => Promise<D1PreparedStatement[]>): Promise<TurnOutcome> => {
    const brandId = stop?.target.brandId;
    if (!brandId) return (await commit(head, rest)) ? { kind: "ok", messages: [] } : superseded();
    const { supportedLanguages } = await loadActiveBrandConfig(env.DB, tenantId, brandId);
    const said = conv.awaiting_field === null ? detectLanguage(text) : null;
    const language = said && supportedLanguages.includes(said) ? said : conv.language;
    const reply = T.optOutConfirmed(language);
    let id = "";
    const ok = await commit(head, async (g) => {
      const owed = { sql: `EXISTS (SELECT 1 FROM conversations WHERE tenant_id = ? AND id = ? AND ${CONFIRMATION_OWED_SQL})`, binds: [tenantId, conversationId] };
      const m = await repo.messageStmt(tenantId, conversationId, { direction: "outbound", sender: "agent", text: reply, masked: null, language, at: now }, g, owed);
      id = m.id;
      const stored = { sql: "EXISTS (SELECT 1 FROM messages WHERE id = ?)", binds: [id] };
      return [
        ...(await rest(g)),
        m.stmt,
        tl("message_outbound", "agent", { message_id: id, kind: "opt_out_confirmation" }, stored),
        env.DB.prepare(`UPDATE conversations SET last_outbound_at = ? WHERE tenant_id = ? AND id = ? AND ${stored.sql}`).bind(now, tenantId, conversationId, id),
        env.DB.prepare(`UPDATE customer_opt_outs AS o SET confirmed_at = ? WHERE o.confirmed_at IS NULL AND ${stored.sql} AND EXISTS (SELECT 1 FROM conversations WHERE tenant_id = ? AND id = ? AND ${OPT_OUT_COVERS_SQL})`).bind(now, id, tenantId, conversationId),
      ];
    });
    if (!ok) return superseded();
    const confirmed = await env.DB.prepare("SELECT 1 AS hit FROM messages WHERE id = ?").bind(id).first();
    return { kind: "ok", messages: confirmed ? [reply] : [] };
  };

  /** Ends an in-progress conversation as opted out: for a STOP with its confirmation, for any other message silently. */
  const endOptedOut = async (stopStmts: (g: CommitGuard) => Promise<D1PreparedStatement[]>): Promise<TurnOutcome> => {
    const head = (wall: number) =>
        repo.fencedHeadStmt(conv, lease, wall, "state = 'opted_out', workflow_stage = 'opt_out', awaiting_field = NULL, confirmation_status = CASE WHEN confirmation_status = 'awaiting' THEN 'none' ELSE confirmation_status END, last_inbound_at = ?, reminder_status = CASE WHEN reminder_status = 'scheduled' THEN 'cancelled' ELSE reminder_status END, updated_at = ?", [now, now]);
    const rest = async (g: CommitGuard) => [
      ...(await stopStmts(g)),
      guardedUpdate(env.DB, "UPDATE ndr_cases SET status = 'closed', outcome = 'opt_out', updated_at = ? WHERE tenant_id = ? AND id = ?", [now, tenantId, conv.case_id], g),
      tl("conversation_closed", "system", { state: "opted_out" }, g),
    ];
    return commitSilent(head, rest);
  };

  /**
   * D3-10 / D3-12: a confirmed-closed, ineligible or contradictory case found by a fresh check
   * (stage "turn": before the engine; "pre_reply": after it, immediately before the reply would
   * be committed). In-progress conversations become ineligible / needs_ops_review (case too);
   * finished ones keep their final state and case outcome and only record the code. Silent, except
   * for the one confirmation of a STOP.
   */
  const commitIneligible = async (
    gate: Extract<TurnGate, { kind: "decided" }>,
    stage: "turn" | "pre_reply",
    extra: (g: CommitGuard) => Promise<D1PreparedStatement[]>,
  ): Promise<TurnOutcome> => {
    const r = gate.result;
    if (r.eligible) throw new Error("commitIneligible: eligible result");
    const inProgress = ACTIVE_STATES.has(conv.state);
    const reason = r.code !== "NDR_CLOSED" ? "ineligible_during_conversation" : inProgress ? "ndr_closed_during_conversation" : "ndr_closed_after_conversation_end";
    const out = await commitSilent(
      (wall) =>
        inProgress
          ? repo.fencedHeadStmt(
              conv,
              lease,
              wall,
              `state = ?, eligibility_code = ?, last_inbound_at = ?,
               reminder_status = CASE WHEN reminder_status = 'scheduled' THEN 'cancelled' ELSE reminder_status END, updated_at = ?`,
              [r.disposition, r.code, now, now],
            )
          : repo.fencedHeadStmt(conv, lease, wall, "eligibility_code = ?, last_inbound_at = ?, updated_at = ?", [r.code, now, now]),
      async (g) => [
        ...(await extra(g)),
        ...(inProgress ? [caseEligibilityStmt(env.DB, tenantId, conv.case_id, r, now, g)] : []),
        ...(gate.ndrStatus === "closed"
          ? [guardedUpdate(env.DB, "UPDATE ndr_cases SET tms_status = 'closed', tms_status_observed_at = ?, updated_at = ? WHERE tenant_id = ? AND id = ?", [now, now, tenantId, conv.case_id], g)]
          : []),
        ...(gate.shipment ? [shipmentSyncStmt(env.DB, tenantId, conv.shipment_id, gate.shipment, now, g)] : []),
        r.disposition === "needs_ops_review"
          ? tl("escalated_to_ops", "system", { stage, code: r.code, reason }, g)
          : tl("conversation_closed", "system", { state: inProgress ? "ineligible" : conv.state, stage, code: r.code, reason }, g),
      ],
    );
    if (out.kind === "ok") log.info("turn_case_ineligible", { conversation_id: conversationId, disposition: r.disposition, code: r.code, stage });
    return out;
  };

  // 0. D3-11, owner decision B: a STOP anywhere but an in-progress, agent-held conversation (closed,
  //    ineligible, finished, opted out, taken over): honoured and confirmed once, no eligibility read
  //    needed. The state does not change. A closed case or finished chat makes no TMS call either, unless a
  //    person still works on the shipment (owner decision 8).
  if (stop && !(ACTIVE_STATES.has(conv.state) && token !== null)) {
    const over = FINISHED_STATES.has(conv.state) || CLOSING_INELIGIBLE.has(conv.eligibility_code ?? "");
    if (over && !(await opsActive(env.DB, conv))) return commitSilent(inboundOnly, await applyStop(null, null));
    const sctx = await loadTurnContext(env, conv);
    const skey = conv.credential_id ? await credentialStore(env).getKeyById(tenantId, conv.credential_id, now) : null;
    if (!skey) log.warn("turn_stop_credential_unavailable", { conversation_id: conversationId });
    const sclient = skey ? await tmsClientForKey(env, skey, "interactive", deps) : null;
    return commitSilent(inboundOnly, await applyStop(sclient, sctx?.awb ?? null));
  }

  // 1. No automated reply for non-outbound cases or during a human takeover: record the inbound message only.
  //    Nor after an opt-out: the message is kept, and nothing is asked of the TMS, the provider or the engine.
  if (NO_AGENT_STATES.has(conv.state) || conv.state === "opted_out" || token === null) {
    log.info("turn_no_agent", { conversation_id: conversationId, state: conv.state, taken_over: token === null });
    return commitSilent(inboundOnly, none);
  }
  // A finished conversation whose case was already found closed / ineligible: silent, no TMS read.
  if (TERMINAL_REPLY_STATES.has(conv.state) && conv.eligibility_code !== null) {
    log.info("turn_no_agent", { conversation_id: conversationId, state: conv.state, code: conv.eligibility_code });
    return commitSilent(inboundOnly, none);
  }
  const tctx = await loadTurnContext(env, conv);
  if (!tctx || !conv.credential_id || !conv.brand_id) {
    log.error("turn_context_missing", { conversation_id: conversationId });
    if (stop) return endOptedOut(await applyStop(null, null));
    if (!(await commit(inboundOnly, none))) return superseded();
    return err(503, "CONVERSATION_STATE_UNAVAILABLE");
  }

  // 2. The conversation's own credential, decrypted only here, server-side.
  const apiKey = await credentialStore(env).getKeyById(tenantId, conv.credential_id, now);
  if (!apiKey) {
    log.warn("turn_credential_unavailable", { conversation_id: conversationId });
    if (stop) return endOptedOut(await applyStop(null, null));
    if (!(await commit(inboundOnly, none))) return superseded();
    return err(503, "CREDENTIAL_UNAVAILABLE");
  }
  const client = await tmsClientForKey(env, apiKey, "interactive", deps);
  const config = await loadActiveBrandConfig(env.DB, tenantId, conv.brand_id);

  // 3. Fresh eligibility before EVERY customer message the agent could answer, BEFORE the engine:
  //    a case that closed (or became contradictory) since the last turn gets no AI call, no agent
  //    reply and no action. In-progress conversations become ineligible / needs_ops_review (case
  //    too); finished ones keep their final state and case outcome and only record the code.
  if (ACTIVE_STATES.has(conv.state) || TERMINAL_REPLY_STATES.has(conv.state)) {
    const gate = await turnEligibility(env, client, conv, tctx.awb, config);
    if (gate.kind === "unknown") {
      log.warn("turn_eligibility_unknown", { conversation_id: conversationId, reason: gate.reason, stop: stop !== null });
      // D3-11: a STOP does not depend on eligibility; it is honoured and confirmed while the TMS is down.
      if (stop) return endOptedOut(await applyStop(client, tctx.awb));
      // Unknown is not closed: nothing is persisted, the state is unchanged, the client retries.
      return gate.error;
    }
    // Opted out at the TMS is no reason to leave the STOP that did it (in a turn that was superseded) unanswered.
    const byOptOut = !gate.result.eligible && (gate.result.code === "SHIPMENT_OPTED_OUT" || gate.result.code === "OPTED_OUT");
    if (!gate.result.eligible && !(stop && byOptOut && ACTIVE_STATES.has(conv.state))) {
      const over = CLOSING_INELIGIBLE.has(gate.result.code) && !(await opsActive(env.DB, conv));
      return commitIneligible(gate, "turn", stop ? await applyStop(over ? null : client, tctx.awb) : none);
    }
  }
  if (stop) {
    const stopStmts = await applyStop(client, tctx.awb);
    return endOptedOut(async (g) => [tl("intent_classified", "agent", { intent: stopSource, category: "opt_out", llm: "not_called" }, g), ...(await stopStmts(g))]);
  }

  if (!prev || !customer || !conv.contact_hmac) {
    log.error("turn_context_missing", { conversation_id: conversationId });
    if (!(await commit(inboundOnly, none))) return superseded();
    return err(503, "CONVERSATION_STATE_UNAVAILABLE");
  }
  // The D1 state column is authoritative (escalation/takeover/eligibility change it outside the engine).
  prev.status = conv.state;
  // A release hands the chat back outside address collection: the next message is not an address line.
  if (prev.status !== "collecting_fields") prev.awaitingField = null;
  // The turn's own checks are seconds old by the time of a write: a takeover may have landed since.
  // (The executor itself checks for an opt-out at the same moment.)
  const refuseWrite = async () => {
    // D1 decides; the actor only coordinates. Every takeover, release and commit moves the version on.
    const same = await env.DB.prepare("SELECT 1 AS hit FROM conversations WHERE tenant_id = ? AND id = ? AND version = ?").bind(tenantId, conversationId, conv.version).first();
    if (!same) return "TAKEN_OVER";
    return (await actorFor(env, conversationId).canAgentSend(token)) ? null : "TAKEN_OVER";
  };
  const engine = buildEngine(env, deps, client, config, provider, refuseWrite);
  const ctx: EngineContext = {
    conversationRef: await modelRef(conversationId),
    tenantId,
    tenantKind: tctx.tenant_kind,
    evalApiEnabled: evalApiEnabled(env),
    brandId: conv.brand_id,
    brandName: tctx.brand_name,
    shipmentId: conv.shipment_id,
    awb: tctx.awb,
    caseId: conv.case_id,
    reasonCode: ReasonCodeSchema.parse(conv.reason_code),
    customer,
    contactHmac: conv.contact_hmac,
    preferredLanguage: conv.language,
    requestedAt: now,
  };

  // 3. Privacy pipeline -> gateway (mock) -> deterministic policy -> ActionExecutor (verified writes).
  //    TMS writes and their ledger rows are governed by the ActionExecutor's own per-AWB lock,
  //    idempotency key and ledger; they are not rolled back if this turn's commit is refused.
  const res: TurnResult = form ? await engine.submitAddress(ctx, prev, form) : await engine.handle(ctx, prev, text);

  // 4. A takeover that landed during the turn invalidates the agent's reply (the takeover
  //    also bumps the D1 fence, so the commit below is refused in that case anyway).
  const canSend = await actorFor(env, conversationId).canAgentSend(token);
  const messages = canSend ? res.messages : [];
  const confirmation: ConversationRow["confirmation_status"] =
    res.trace.intent === "confirm_yes" ? "confirmed" : res.trace.intent === "confirm_no" ? "declined" : res.state.status === "awaiting_confirmation" ? "awaiting" : conv.confirmation_status === "awaiting" ? "none" : conv.confirmation_status;
  const meta = turnMetadata(res.state, confirmation);
  if (!canSend) meta.state = "human_takeover";
  const stateCt = await repo.encryptState(tenantId, conversationId, { ...res.state, status: meta.state });
  const ex = res.trace.execution;
  if (ex) acted = { ex, payload: prev.pending?.payload ?? {} };
  /** What the engine did this turn, independent of whether its reply is sent. */
  const engineStmts = (g: CommitGuard, replying: boolean): D1PreparedStatement[] => {
    const stmts: D1PreparedStatement[] = [tl("intent_classified", "agent", { intent: res.trace.intent, category: res.trace.category, llm: res.trace.llm }, g)];
    if (replying && res.state.status === "awaiting_confirmation" && res.state.pending) stmts.push(tl("readback_sent", "agent", { action_type: res.state.pending.actionType }, g));
    if (ex) {
      if (res.trace.intent === "confirm_yes") stmts.push(tl("customer_confirmed", "customer", { action_type: ex.actionType }, g));
      stmts.push(...actionStmts(ex, prev.pending?.payload ?? null, g));
    }
    return stmts;
  };

  // An opt-out landed during the turn: end silently, like any suppressed turn. A write that had already
  // reached the TMS keeps its real outcome in the ledger, the timeline and the shipment; it is just not announced.
  const suppressedNow = async () => (await env.DB.prepare(`SELECT 1 AS hit FROM conversations WHERE tenant_id = ? AND id = ? AND ${SUPPRESSED_SQL}`).bind(tenantId, conversationId).first()) !== null;
  const endSilently = () => endOptedOut(async (g) => engineStmts(g, false));
  if (ex?.code === "OPTED_OUT" || (await suppressedNow())) return endSilently();

  // 4b. D3-12: a last fresh eligibility check immediately before a reply is committed and returned:
  //     the NDR may have closed while the turn ran, after the first check. A reply reporting this
  //     turn's own VERIFIED write is exempt: that write is what closes the NDR (reattempt / RTO),
  //     and a verified result is the one thing a customer may be told is done.
  if (messages.length > 0 && ex?.outcome !== "verified") {
    const last = await turnEligibility(env, client, conv, tctx.awb, config);
    if (last.kind === "unknown") {
      // No reply while eligibility is unknown: the existing retryable error. Only a write's outcome is kept.
      log.warn("turn_final_eligibility_unknown", { conversation_id: conversationId, reason: last.reason, action_outcome: ex?.outcome ?? null });
      await recordActed("eligibility_unknown");
      return last.error;
    }
    if (!last.result.eligible) return commitIneligible(last, "pre_reply", async (g) => engineStmts(g, false));
  }

  // 5. Fenced commit: state transition, inbound + outbound messages and timeline together, or nothing.
  //    A reply also needs that no opt-out has landed since (step 4b can take seconds).
  const committed = await commit(
    (wall) => repo.turnCommitHead(conv, lease, wall, stateCt, meta, now, messages.length > 0, messages.length > 0 ? { where: `NOT ${SUPPRESSED_SQL}`, binds: [] } : undefined),
    async (g) => {
      const stmts = engineStmts(g, true);
      if (!canSend) stmts.push(tl("policy_denied", "system", { code: "TAKEOVER_DURING_TURN", discarded_messages: res.messages.length }, g));
      if (meta.state !== conv.state) {
        if (meta.state === "escalated") stmts.push(tl("escalated_to_ops", "agent", { code: ex?.code ?? res.trace.category }, g));
        if (["verified_closed", "closed_polite", "opted_out", "escalated"].includes(meta.state)) stmts.push(tl("conversation_closed", "system", { state: meta.state }, g));
        const caseUpdate = caseOutcome(meta.state, ex?.actionType ?? null);
        if (caseUpdate) {
          stmts.push(guardedUpdate(env.DB, "UPDATE ndr_cases SET status = ?, outcome = COALESCE(?, outcome), updated_at = ? WHERE tenant_id = ? AND id = ?", [caseUpdate.status, caseUpdate.outcome, now, tenantId, conv.case_id], g));
        }
      }
      for (const m of messages) {
        const out = await repo.messageStmt(tenantId, conversationId, { direction: "outbound", sender: "agent", text: m, masked: null, language: res.state.language, at: now }, g);
        stmts.push(out.stmt, tl("message_outbound", "agent", { message_id: out.id }, g));
      }
      return stmts;
    },
  );
  if (!committed) {
    if (messages.length > 0 && (await suppressedNow())) return endSilently();
    // Lease expired, a newer turn or a takeover fenced this one off: nothing was persisted and
    // no reply is returned. The customer resends; the newer state is untouched.
    log.warn("turn_not_committed", { conversation_id: conversationId, action_outcome: ex?.outcome ?? null, action_code: ex?.code ?? null });
    return superseded();
  }
  log.info("turn_processed", {
    conversation_id: conversationId,
    intent: res.trace.intent,
    category: res.trace.category,
    llm: res.trace.llm,
    action_outcome: ex?.outcome ?? null,
    action_code: ex?.code ?? null,
    state: meta.state,
    outbound_count: messages.length,
  });
  return { kind: "ok", messages };
}

/**
 * A confirmed write that recovery gave up, and nobody else knows of: the date can no longer be booked (and is
 * never changed silently), or the customer wrote again or an operator stepped in before it could be completed.
 */
export const GIVEN_UP_CODES = ["DATE_IN_PAST", "DATE_BEYOND_WINDOW", "SUNDAY", "CUSTOMER_WROTE_AGAIN", "CONVERSATION_MOVED_ON"] as const;
/** Given up, but settled since: a newer action was made, or the customer then said no. */
const REPLACED_SQL = `(EXISTS (SELECT 1 FROM shipment_actions a JOIN shipment_actions n ON n.tenant_id = a.tenant_id AND n.shipment_id = a.shipment_id AND n.action_type <> 'opt_out' AND n.rowid > a.rowid WHERE a.id = ?)
  OR EXISTS (SELECT 1 FROM conversations c WHERE c.tenant_id = ? AND c.shipment_id = ? AND c.confirmation_status = 'declined'))`;

function caseOutcome(state: ConversationStateName, actionType: string | null): { status: string; outcome: string | null } | null {
  switch (state) {
    case "verified_closed":
      return { status: "resolved", outcome: actionType === "reattempt" ? "reattempt_scheduled" : actionType };
    case "escalated":
      return { status: "escalated", outcome: null };
    case "opted_out":
      return { status: "closed", outcome: "opt_out" };
    case "closed_polite":
      return { status: "closed", outcome: "closed_polite" };
    default:
      return null;
  }
}

/**
 * The outcome of a write whose own turn could not record it (the Worker died, the turn was superseded, or
 * eligibility could not be read again): the shipment timeline (M4.4) and, when verified, the local shipment
 * and case. A confirmed write that recovery could not complete goes to a person. A case someone has since
 * resolved or closed is left alone. Everything applies only if the action has no outcome event yet, so the event
 * itself comes last. `payload` null: it could not be read, so the shipment is left to the next TMS read.
 */
export function outcomeStmts(
  db: D1Database,
  a: Pick<ActionRecord, "id" | "tenantId" | "shipmentId" | "caseId" | "actionType"> & { payload: Record<string, unknown> | null },
  r: ExecuteResult,
  now: number,
  stage: "recovery" | "superseded_turn" | "eligibility_unknown" | "late",
  /** When the outcome was seen; a shipment read since then is newer and stays. Default: now. */
  seenAt?: number,
): D1PreparedStatement[] {
  const only = outcomeNotRecorded(a, r.unresolved);
  const event = timelineStmt(db, { tenantId: a.tenantId, shipmentId: a.shipmentId, caseId: a.caseId, conversationId: null, eventType: outcomeEvent(r), actor: "system", detail: { action_id: a.id, action_type: a.actionType, outcome: r.outcome, code: r.code ?? null, reconciled: r.reconciled ?? false, stage }, at: now }, only);
  const stmts: D1PreparedStatement[] = [];
  if (r.outcome === "verified" && a.payload) {
    const current: SqlCondition = seenAt === undefined || a.actionType === "opt_out" ? only : { sql: `${only.sql} AND (last_read_at IS NULL OR last_read_at <= ?)`, binds: [...only.binds, seenAt] };
    stmts.push(...verifiedShipmentSync(db, a.tenantId, a.shipmentId, a.actionType, a.payload, now, current));
  }
  if (a.actionType === "opt_out") return [...stmts, event];
  const kase = (status: string, outcome: string | null, when: SqlCondition = only) =>
    stmts.push(guardedUpdate(db, "UPDATE ndr_cases SET status = ?, outcome = COALESCE(?, outcome), updated_at = ? WHERE tenant_id = ? AND id = ? AND status NOT IN ('resolved', 'closed')", [status, outcome, now, a.tenantId, a.caseId], when));
  const alone = stage === "recovery" || stage === "late";
  const givenUp = (GIVEN_UP_CODES as readonly string[]).includes(r.code ?? "") || (r.outcome === "failed" && r.code !== "RTO_TERMINAL");
  if (r.outcome === "verified") kase("resolved", a.actionType === "reattempt" ? "reattempt_scheduled" : a.actionType);
  else if (r.outcome === "needs_human_review") kase("needs_ops_review", null);
  else if (alone && givenUp) kase("needs_ops_review", null, r.code === "CONVERSATION_MOVED_ON" ? { sql: `${only.sql} AND NOT ${REPLACED_SQL}`, binds: [...only.binds, a.id, a.tenantId, a.shipmentId] } : only);
  return [...stmts, event];
}

/** Mirror a VERIFIED action onto the local shipment row (the TMS stays the source of truth). */
export function verifiedShipmentSync(db: D1Database, tenantId: string, shipmentId: string, actionType: string, confirmed: Record<string, unknown> | null, now: number, g?: CommitGuard | SqlCondition): D1PreparedStatement[] {
  const stmt = (sql: string, ...a: unknown[]) => guardedUpdate(db, sql, a, g);
  switch (actionType) {
    case "reattempt": {
      // The payload the customer confirmed (prev.pending); the executor verified it on a fresh read.
      const date = typeof confirmed?.date === "string" ? confirmed.date : null;
      const slot = typeof confirmed?.slot === "string" && (SLOTS as readonly string[]).includes(confirmed.slot) ? confirmed.slot : null;
      return [stmt("UPDATE shipments SET status = 'REATTEMPT_SCHEDULED', next_attempt_date = ?, next_attempt_slot = ?, updated_at = ? WHERE tenant_id = ? AND id = ? AND rto_verified_at IS NULL", date, slot, now, tenantId, shipmentId)];
    }
    case "rto":
      return [stmt("UPDATE shipments SET status = 'RTO_CONFIRMED', rto_verified_at = COALESCE(rto_verified_at, ?), next_attempt_date = NULL, next_attempt_slot = NULL, updated_at = ? WHERE tenant_id = ? AND id = ?", now, now, tenantId, shipmentId)];
    case "opt_out":
      return [stmt("UPDATE shipments SET opted_out = 1, updated_at = ? WHERE tenant_id = ? AND id = ?", now, tenantId, shipmentId)];
    case "payment_mode":
      return [stmt("UPDATE shipments SET payment_mode = 'PREPAID_PENDING', updated_at = ? WHERE tenant_id = ? AND id = ?", now, tenantId, shipmentId)];
    default:
      return [];
  }
}

// ================================================================ timer (reminder -> escalation)

export type TimerOutcome =
  | { kind: "wait"; dueAt: number; timerKind: "reminder" | "escalation" }
  | { kind: "done"; result: string }
  /** Another turn/timer holds the D1 lease, or it moved the conversation on: retry shortly. */
  | { kind: "busy" };

interface JobRow {
  id: string;
  kind: "reminder" | "escalation";
  status: "scheduled" | "sent" | "suppressed" | "cancelled" | "escalated";
  due_at: number;
  updated_at: number;
}

/**
 * Runs a conversation's timer at `deps.clock.now()`. Idempotent: every effect is
 * guarded by a conditional D1 claim, so duplicate alarms, the cron sweep and a
 * restarted actor cannot produce a second reminder or escalation. It takes the same
 * fenced D1 lease as a customer turn (no wait: busy -> the caller retries), and every
 * state change commits through a fenced head, so a timer never interleaves with a turn.
 */
export async function processTimer(env: AppEnv, deps: ServiceDeps, tenantId: string, conversationId: string): Promise<TimerOutcome> {
  const repo = new ConversationRepository(env.DB, keys(env).data);
  const lease = await repo.acquireLease(tenantId, conversationId, `timer_${crypto.randomUUID()}`, wallNow(deps), TIMER_LEASE_MS);
  if (!lease) return (await repo.get(tenantId, conversationId)) ? { kind: "busy" } : { kind: "done", result: "NO_CONVERSATION" };
  try {
    return await timerUnderLease(env, deps, repo, lease, tenantId, conversationId);
  } finally {
    await repo.releaseLease(lease).catch(() => undefined);
  }
}

async function timerUnderLease(env: AppEnv, deps: ServiceDeps, repo: ConversationRepository, lease: ConversationLease, tenantId: string, conversationId: string): Promise<TimerOutcome> {
  const now = deps.clock.now();
  const conv = await repo.get(tenantId, conversationId);
  if (!conv || !conv.brand_id) return { kind: "done", result: "NO_CONVERSATION" };
  const { results: jobs } = await env.DB.prepare("SELECT id, kind, status, due_at, updated_at FROM reminder_jobs WHERE tenant_id = ? AND conversation_id = ?")
    .bind(tenantId, conversationId)
    .all<JobRow>();
  const reminder = jobs.find((j) => j.kind === "reminder");
  const escalation = jobs.find((j) => j.kind === "escalation");
  if (!reminder) return { kind: "done", result: "NO_JOB" };
  const log = logger(deps);
  const tl = (eventType: TimelineEntry["eventType"], actor: TimelineEntry["actor"], detail: TimelineEntry["detail"] = {}, g?: CommitGuard): D1PreparedStatement =>
    timelineStmt(env.DB, { tenantId, shipmentId: conv.shipment_id, caseId: conv.case_id, conversationId, eventType, actor, detail, at: now }, g);
  // "none" / "suppressed" below only move one-way bookkeeping flags (scheduled -> cancelled/suppressed);
  // they change no state, version or message, so they need no fence.
  const cancelScheduled = (status: "cancelled" | "suppressed") =>
    env.DB.prepare("UPDATE reminder_jobs SET status = ?, updated_at = ? WHERE tenant_id = ? AND conversation_id = ? AND status = 'scheduled'").bind(status, now, tenantId, conversationId);
  const convReminderStatus = (status: ConversationRow["reminder_status"]) =>
    env.DB.prepare("UPDATE conversations SET reminder_status = ?, updated_at = ? WHERE tenant_id = ? AND id = ? AND reminder_status IN ('scheduled', 'sent')").bind(status, now, tenantId, conversationId);

  const config = await loadActiveBrandConfig(env.DB, tenantId, conv.brand_id);
  const suppression = new D1SuppressionStore(env.DB, deps.clock);
  // The same test the reminder's own commit makes: were it looser here, the commit would refuse and the timer retry forever.
  const flagged = await env.DB.prepare(`SELECT 1 AS hit FROM conversations WHERE tenant_id = ? AND id = ? AND ${SUPPRESSED_SQL}`).bind(tenantId, conversationId).first();
  const suppressed = !!flagged || (conv.contact_hmac ? await suppression.isSuppressed({ tenantId, brandId: conv.brand_id, contactHmac: conv.contact_hmac, shipmentId: conv.shipment_id }) : false);
  const st: ReminderState = {
    openedAt: conv.created_at,
    lastInboundAt: conv.last_inbound_at,
    reminderSentAt: reminder.status === "sent" ? reminder.updated_at : null,
    escalatedAt: escalation?.status === "escalated" ? escalation.updated_at : null,
    closed: !ACTIVE_STATES.has(conv.state),
  };
  const d = decideReminderTimer(st, now, config, suppressed);

  if (d.kind === "none") {
    await env.DB.batch([cancelScheduled("cancelled"), env.DB.prepare("UPDATE conversations SET reminder_status = 'cancelled', updated_at = ? WHERE tenant_id = ? AND id = ? AND reminder_status = 'scheduled'").bind(now, tenantId, conversationId)]);
    return { kind: "done", result: "NOT_NEEDED" };
  }
  if (d.kind === "suppressed") {
    const r = await env.DB.batch([cancelScheduled("suppressed"), convReminderStatus("suppressed")]);
    if ((r[0]?.meta.changes ?? 0) > 0) await env.DB.batch([tl("reminder_suppressed", "system", { code: "OPTED_OUT" })]);
    return { kind: "done", result: "SUPPRESSED" };
  }
  if (d.kind === "wait") return { kind: "wait", dueAt: d.dueAt, timerKind: st.reminderSentAt === null ? "reminder" : "escalation" };

  if (d.kind === "send_reminder") {
    if (reminder.status !== "scheduled") return { kind: "done", result: "REMINDER_NOT_SCHEDULED" };
    // R1: closed / RTO / opted-out / unreadable cases never get a reminder. Fresh reads first.
    const recheck = await recheckEligibility(env, deps, conv, config);
    if (!recheck.eligible) {
      const state: ConversationStateName = recheck.disposition;
      await deps.beforeCommit?.(conversationId);
      const h = repo.fencedHeadStmt(conv, lease, wallNow(deps), "state = ?, eligibility_code = ?, reminder_status = 'suppressed', updated_at = ?", [state, recheck.code, now]);
      const g = h.guard;
      const r = await env.DB.batch([
        h.stmt,
        guardedUpdate(env.DB, "UPDATE reminder_jobs SET status = 'suppressed', updated_at = ? WHERE tenant_id = ? AND conversation_id = ? AND status = 'scheduled'", [now, tenantId, conversationId], g),
        guardedUpdate(env.DB, "UPDATE ndr_cases SET eligibility = ?, eligibility_code = ?, eligibility_checked_at = ?, status = ?, updated_at = ? WHERE tenant_id = ? AND id = ?", [recheck.disposition, recheck.code, now, caseStatusFor(recheck), now, tenantId, conv.case_id], g),
        tl("reminder_suppressed", "system", { code: recheck.code }, g),
        ...(recheck.disposition === "needs_ops_review" ? [tl("escalated_to_ops", "system", { stage: "reminder", code: recheck.code }, g)] : []),
      ]);
      if ((r[0]?.meta.changes ?? 0) === 0) return { kind: "busy" }; // fenced off: re-evaluate on the retry
      log.info("reminder_suppressed", { conversation_id: conversationId, code: recheck.code });
      return { kind: "done", result: `INELIGIBLE:${recheck.code}` };
    }
    const wishes = await new D1ContactPreferences(env.DB).current({ tenantId, brandId: conv.brand_id, contactHmac: conv.contact_hmac ?? "", shipmentId: conv.shipment_id }, now);
    // The customer asked for no messages until later: the reminder moves to that time.
    const hold = await env.DB.prepare(`SELECT 1 AS hit FROM conversations WHERE tenant_id = ? AND id = ? AND ${HELD_SQL}`).bind(tenantId, conversationId, now).first();
    if (hold) {
      const { holdUntil } = wishes;
      // No known end: it is looked at again every day, and never lapses by itself.
      const dueAt = holdUntil ?? now + OPEN_HOLD_RECHECK_MS;
      await env.DB.prepare("UPDATE reminder_jobs SET due_at = ?, updated_at = ? WHERE id = ? AND status = 'scheduled'").bind(dueAt, now, reminder.id).run();
      return { kind: "wait", dueAt, timerKind: "reminder" };
    }
    // Asked for fewer messages: no reminder at all. A person follows up at once instead of after it.
    if (wishes.frequency !== null && conv.reminder_count === 0 && ESCALATABLE_STATES.has(conv.state)) {
      await deps.beforeCommit?.(conversationId);
      const h = repo.fencedHeadStmt(conv, lease, wallNow(deps), "state = 'escalated', reminder_status = 'suppressed', updated_at = ?", [now], { where: "last_inbound_at IS NULL", binds: [] });
      const r = await env.DB.batch([
        h.stmt,
        guardedUpdate(env.DB, "UPDATE reminder_jobs SET status = 'suppressed', updated_at = ? WHERE tenant_id = ? AND conversation_id = ? AND status = 'scheduled'", [now, tenantId, conversationId], h.guard),
        guardedUpdate(env.DB, "UPDATE ndr_cases SET status = 'escalated', updated_at = ? WHERE tenant_id = ? AND id = ?", [now, tenantId, conv.case_id], h.guard),
        tl("reminder_suppressed", "system", { code: "FEWER_MESSAGES" }, h.guard),
        tl("escalated_to_ops", "system", { code: "FEWER_MESSAGES" }, h.guard),
        tl("conversation_closed", "system", { state: "escalated" }, h.guard),
      ]);
      if ((r[0]?.meta.changes ?? 0) === 0) return { kind: "busy" };
      log.info("reminder_suppressed", { conversation_id: conversationId, code: "FEWER_MESSAGES" });
      return { kind: "done", result: "FEWER_MESSAGES" };
    }
    const escalateDue = now + config.escalateAfterReminderMinutes * 60_000;
    const escalationJob = (g?: CommitGuard) => {
      const sql = "INSERT OR IGNORE INTO reminder_jobs (id, tenant_id, conversation_id, kind, due_at, status, created_at, updated_at)";
      const v = [`rj_${conversationId}_escalation`, tenantId, conversationId, escalateDue, now, now];
      return g ? env.DB.prepare(`${sql} SELECT ?, ?, ?, 'escalation', ?, 'scheduled', ?, ? WHERE ${GUARD_SQL}`).bind(...v, ...guardBinds(g)) : env.DB.prepare(`${sql} VALUES (?, ?, ?, 'escalation', ?, 'scheduled', ?, ?)`).bind(...v);
    };
    const markSent = (g?: CommitGuard) => guardedUpdate(env.DB, "UPDATE reminder_jobs SET status = 'sent', updated_at = ? WHERE id = ? AND status = 'scheduled'", [now, reminder.id], g);
    if (conv.reminder_count > 0) {
      // Already sent (reminder_count CHECK <= 1 is the schema backstop): never resend; complete the bookkeeping.
      await env.DB.batch([markSent(), escalationJob()]);
      return { kind: "wait", dueAt: escalateDue, timerKind: "escalation" };
    }
    // ONE fenced transaction: the at-most-once claim (reminder_count 0 -> 1 at the version read,
    // no inbound reply since) AND the persisted message, its timeline and the escalation job.
    // Stage 3 channel = the internal web-chat conversation: the reminder is PERSISTED as an outbound
    // message (shown by the Stage 5 UI). No WhatsApp/SMS is sent or claimed.
    const text = T.reminder(conv.language);
    await deps.beforeCommit?.(conversationId);
    const h = repo.fencedHeadStmt(conv, lease, wallNow(deps), "reminder_count = 1, reminder_status = 'sent', last_outbound_at = ?, updated_at = ?", [now, now], {
      // Suppression is decided inside the update: an opt-out that lands after the check above still wins.
      where: `reminder_count = 0 AND last_inbound_at IS NULL AND NOT ${SUPPRESSED_SQL} AND NOT ${HELD_SQL}`,
      binds: [now],
    });
    const g = h.guard;
    const msg = await repo.messageStmt(tenantId, conversationId, { direction: "outbound", sender: "agent", text, masked: null, language: conv.language, at: now }, g);
    const r = await env.DB.batch([
      h.stmt,
      markSent(g),
      msg.stmt,
      tl("reminder_sent", "agent", { message_id: msg.id, channel: "web_chat_persisted" }, g),
      tl("message_outbound", "agent", { message_id: msg.id, kind: "reminder" }, g),
      escalationJob(g),
      tl("reminder_scheduled", "system", { kind: "escalation", due_at: escalateDue }, g),
    ]);
    if ((r[0]?.meta.changes ?? 0) === 0) return { kind: "busy" }; // a turn / takeover moved the conversation on
    log.info("reminder_sent", { conversation_id: conversationId });
    return { kind: "wait", dueAt: escalateDue, timerKind: "escalation" };
  }

  // d.kind === "escalate": one escalation to Ops, then nothing more (one fenced transaction).
  if (escalation?.status !== "scheduled") return { kind: "done", result: "ESCALATION_NOT_SCHEDULED" };
  if (!ESCALATABLE_STATES.has(conv.state)) return { kind: "done", result: "NOT_ESCALATABLE" };
  await deps.beforeCommit?.(conversationId);
  const h = repo.fencedHeadStmt(conv, lease, wallNow(deps), "state = 'escalated', reminder_status = 'escalated', updated_at = ?", [now], {
    where: "state IN ('opened', 'awaiting_reply', 'collecting_fields', 'awaiting_confirmation')",
    binds: [],
  });
  const g = h.guard;
  const r = await env.DB.batch([
    h.stmt,
    guardedUpdate(env.DB, "UPDATE reminder_jobs SET status = 'escalated', updated_at = ? WHERE tenant_id = ? AND conversation_id = ? AND kind = 'escalation' AND status = 'scheduled'", [now, tenantId, conversationId], g),
    guardedUpdate(env.DB, "UPDATE ndr_cases SET status = 'escalated', updated_at = ? WHERE tenant_id = ? AND id = ?", [now, tenantId, conv.case_id], g),
    tl("escalated_to_ops", "system", { code: "NO_REPLY_AFTER_REMINDER" }, g),
    tl("conversation_closed", "system", { state: "escalated" }, g),
  ]);
  if ((r[0]?.meta.changes ?? 0) === 0) return { kind: "busy" };
  log.info("escalated_no_reply", { conversation_id: conversationId });
  return { kind: "done", result: "ESCALATED" };
}

/**
 * Fires a conversation's timer through the service with injected deps (fake clock, fake TMS)
 * (processTimer takes the same fenced D1 lease the alarm path uses), then records the next
 * timer on the actor. Production timers go through ConversationActor.alarm(); this is the
 * identical workflow for fake-clock tests and the gold API eval.
 */
export async function fireTimer(env: AppEnv, deps: ServiceDeps, tenantId: string, conversationId: string): Promise<TimerOutcome> {
  const stub = actorFor(env, conversationId);
  const out = await processTimer(env, deps, tenantId, conversationId);
  if (out.kind === "wait") await stub.scheduleTimer(out.timerKind, out.dueAt, { tenantId, conversationId }, { arm: deps.armTimers !== false });
  else if (out.kind === "done") await stub.cancelTimer();
  return out;
}

async function recheckEligibility(env: AppEnv, deps: ServiceDeps, conv: ConversationRow, config: BrandConfig): Promise<EligibilityResult> {
  const now = deps.clock.now();
  const key = conv.credential_id ? await credentialStore(env).getKeyById(conv.tenant_id, conv.credential_id, now) : null;
  const row = await env.DB.prepare("SELECT s.awb AS awb, c.tms_status AS tms_status FROM shipments s JOIN ndr_cases c ON c.tenant_id = s.tenant_id AND c.shipment_id = s.id WHERE c.tenant_id = ? AND c.id = ?")
    .bind(conv.tenant_id, conv.case_id)
    .first<{ awb: string; tms_status: "open" | "closed" | null }>();
  if (!key || !row) return { eligible: false, disposition: "needs_ops_review", code: "SHIPMENT_UNREADABLE" };
  const client = await tmsClientForKey(env, key, "background", deps);
  const look = await client.lookupNdr(row.awb);
  const sh = shipmentEvidence(await client.getShipment(row.awb));
  if (sh.value) await shipmentSyncStmt(env.DB, conv.tenant_id, conv.shipment_id, sh.value, now).run();
  const lookStatus = look.kind === "ok" && look.value ? look.value.status : null;
  if (lookStatus === "closed") await env.DB.prepare("UPDATE ndr_cases SET tms_status = 'closed', tms_status_observed_at = ?, updated_at = ? WHERE tenant_id = ? AND id = ?").bind(now, now, conv.tenant_id, conv.case_id).run();
  const ledger = new D1ActionLedger(env.DB, keys(env).data);
  const local = await ledger.localState(conv.tenant_id, conv.shipment_id);
  // Mid-conversation: NDR/shipment disagreement goes to Ops (evaluateTurnEligibility). An
  // unreadable shipment keeps the reminder policy: no reminder, Ops review ([ASSUMPTION] 8).
  const evaluate = sh.evidence.kind === "unavailable" ? evaluateEligibility : evaluateTurnEligibility;
  return evaluate({
    awb: row.awb,
    ndr: {
      awb: look.kind === "ok" && look.value ? look.value.ndr.awb : row.awb,
      reason: normalizeReasonCode(conv.reason_code),
      status: lookStatus,
      localStatus: row.tms_status,
    },
    shipment: sh.evidence,
    contact: { usable: conv.contact_hmac !== null },
    suppressed: false,
    local: { verifiedRto: local.verifiedRto, verifiedOptOut: local.verifiedOptOut },
    brand: config,
  });
}

// ================================================================ human takeover (Ops console is Stage 6)

export async function takeoverConversation(env: AppEnv, deps: ServiceDeps, tenantId: string, conversationId: string, operatorId: string): Promise<boolean> {
  const now = deps.clock.now();
  const repo = new ConversationRepository(env.DB, keys(env).data);
  const stub = actorFor(env, conversationId);
  let repeated = false;
  const holdActor = async () => {
    await stub.takeover(operatorId); // invalidates any in-flight agent turn's reply
    await stub.cancelTimer();
    // A release that ran between the two writes must not leave the actor held.
    const after = await repo.get(tenantId, conversationId);
    if (after?.takeover_operator_id !== operatorId) await stub.release(operatorId);
    return true;
  };
  // Optimistic: retried only if a turn or timer moved the row between the read and the update.
  for (let attempt = 0; attempt < 3; attempt++) {
    const { conv, blocked } = await takeoverCheck(env.DB, repo, tenantId, conversationId, operatorId);
    if (!conv || blocked) return false;
    if (conv.state === "human_takeover") {
      if (!repeated) return true; // already held by this operator
      return holdActor(); // stored by a try that D1 answered with an error
    }
    // Every statement of the batch (one transaction) carries the same condition; the head runs last.
    const where = `tenant_id = ? AND id = ? AND version = ? AND ${TAKEABLE_SQL}`;
    const at = [tenantId, conversationId, conv.version];
    // The D1 head comes first: it decides which operator wins, and bumping lease_fence (and version) and
    // clearing the owner makes any in-flight turn or timer commit fail its fenced head.
    const stmts = [
      env.DB.prepare(`UPDATE reminder_jobs SET status = 'cancelled', updated_at = ? WHERE tenant_id = ? AND conversation_id = ? AND status = 'scheduled' AND EXISTS (SELECT 1 FROM conversations WHERE ${where})`).bind(now, tenantId, conversationId, ...at),
      env.DB.prepare(
        `INSERT INTO shipment_timeline (tenant_id, shipment_id, case_id, conversation_id, event_type, actor, detail_json, at)
         SELECT ?, ?, ?, ?, 'takeover_started', 'operator', ?, ? WHERE EXISTS (SELECT 1 FROM conversations WHERE ${where})`,
      ).bind(tenantId, conv.shipment_id, conv.case_id, conversationId, JSON.stringify(sanitizeDetail({ operator_id: operatorId, epoch: conv.takeover_epoch + 1 })), now, ...at),
      env.DB.prepare(
        `UPDATE conversations SET takeover_prior_state = state, state = 'human_takeover', takeover_operator_id = ?, takeover_epoch = takeover_epoch + 1, takeover_at = ?,
           reminder_status = CASE WHEN reminder_status = 'scheduled' THEN 'cancelled' ELSE reminder_status END, version = version + 1, updated_at = ?,
           lease_owner = NULL, lease_expires_at = NULL, lease_fence = lease_fence + 1
         WHERE ${where}`,
      ).bind(operatorId, now, now, ...at),
    ];
    const res = await safeToRepeat(() => env.DB.batch(stmts), () => (repeated = true)); // the version admits it once
    if ((res[2]?.meta.changes ?? 0) === 0) continue;
    return holdActor();
  }
  return false;
}

/**
 * Hands control back. The agent resumes only if the conversation was live when taken over and nothing
 * finished it since (opt-out, RTO, a booking, closed NDR). Reminders are NOT re-armed.
 */
export async function releaseConversation(env: AppEnv, deps: ServiceDeps, tenantId: string, conversationId: string, operatorId: string): Promise<boolean> {
  const now = deps.clock.now();
  const repo = new ConversationRepository(env.DB, keys(env).data);
  const [conv, target] = await Promise.all([repo.get(tenantId, conversationId), releaseTarget(env.DB, { tenant_id: tenantId, id: conversationId })]);
  if (!conv || conv.state !== "human_takeover" || conv.takeover_operator_id !== operatorId) return false;
  await deps.beforeCommit?.(conversationId);
  const where = "tenant_id = ? AND id = ? AND version = ? AND state = 'human_takeover' AND takeover_operator_id = ?";
  const at = [tenantId, conversationId, conv.version, operatorId];
  const stmts = [
    env.DB.prepare(
      `INSERT INTO shipment_timeline (tenant_id, shipment_id, case_id, conversation_id, event_type, actor, detail_json, at)
       SELECT ?, ?, ?, ?, 'takeover_released', 'operator', ?, ? WHERE EXISTS (SELECT 1 FROM conversations WHERE ${where})`,
    ).bind(tenantId, conv.shipment_id, conv.case_id, conversationId, JSON.stringify(sanitizeDetail({ operator_id: operatorId })), now, ...at),
    // Suppression, a verified write and RTO are decided inside the update, so whatever committed wins.
    env.DB.prepare(
      `UPDATE conversations SET state = CASE WHEN ${SUPPRESSED_SQL} THEN 'opted_out' WHEN ${SETTLED_SQL} THEN 'verified_closed' WHEN ${SHIPMENT_RTO_SQL} THEN 'ineligible' ELSE ? END,
         eligibility_code = CASE WHEN ${SETTLED_SQL} THEN eligibility_code WHEN ${SHIPMENT_RTO_SQL} THEN 'SHIPMENT_RTO' ELSE COALESCE(?, eligibility_code) END,
         takeover_operator_id = NULL, takeover_prior_state = NULL, version = version + 1, updated_at = ?
       WHERE ${where}`,
    ).bind(target.state, target.code, now, ...at),
  ];
  let repeated = false;
  const res = await safeToRepeat(() => env.DB.batch(stmts), () => (repeated = true)); // the version admits it once
  if ((res[1]?.meta.changes ?? 0) === 0) {
    // After an error an earlier try may have released it: only the row can tell.
    const after = repeated ? await repo.get(tenantId, conversationId) : conv;
    if (after?.takeover_operator_id === operatorId) return false;
  }
  // D1 has released. The actor is retried once; if it still fails, the next turn frees it.
  const stub = actorFor(env, conversationId);
  await stub
    .release(operatorId)
    .catch(() => stub.release(operatorId))
    .catch((e: unknown) => logger(deps).warn("actor_release_failed", { conversation_id: conversationId, error: e instanceof Error ? e.name : "unknown" }));
  return true;
}
