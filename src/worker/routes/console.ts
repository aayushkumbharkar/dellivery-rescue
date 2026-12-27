/**
 * Ops console API, /api/console/* (M5). Every route except login and guest needs a valid operator session,
 * and the tenant always comes from that session, never from the request. Errors use
 * {error:{code,message}} with codes only; request bodies and message text are never logged.
 */
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { createLogger } from "../../domain/logging/logger";
import { decryptField } from "../../domain/privacy/crypto";
import { D1ContactPreferences, readPreferences, type PreferenceRow } from "../db/d1-contact-preferences";
import { D1SuppressionStore } from "../db/d1-suppression-store";
import { isAddressReadback } from "../../domain/conversation/templates";
import { istDate, isValidCalendarDate, systemClock } from "../../domain/time/ist";
import { DEMO_TENANT_ID } from "../config/tenants";
import { LanguageSchema } from "../../shared/contracts/domain";
import {
  isSessionSecret,
  operatorByAccessKey,
  operatorForSession,
  revokeSessions,
  SESSION_COOKIE,
  SESSION_TTL_MS,
  signSession,
  verifySession,
  type Operator,
} from "../console/auth";
import { maskMessage, maskName, maskPhone, maskPincode } from "../console/masking";
import { computeMetrics } from "../console/metrics";
import { admitGuest, createGuest, releaseIfGuestGone } from "../console/guest";
import { admitGuestSession, GuestLimitError, type Admit } from "../console/guest-limits";
import { demoEnabled, GUEST_TTL_MS, isGuestId } from "../console/guest-rules";
import { chatLinkPath, createChatLink, DEFAULT_CHAT_LINK_TTL_MS } from "../chat/link";
import { operatorAction, OperatorActionSchema } from "../console/operator-actions";
import { operatorSend } from "../console/operator-send";
import { startCaseChat } from "../console/start-chat";
import { takeoverCheck } from "../console/takeover-rules";
import { auditStmt, getCase, listBrands, listCases, metricFacts, readTimeline, timelineOf, type CaseDetailRow, type CaseFilters } from "../db/console-repo";
import { ConversationRepository, type ConversationRow, type MessageRow } from "../db/conversation-repo";
import { D1ActionLedger } from "../db/d1-action-ledger";
import { MAX_MESSAGE_CHARS, releaseConversation, takeoverConversation, type ServiceDeps } from "../conversations/service";
import { isBase64Key32, type AppEnv } from "../env";

type Ctx = Context<{ Bindings: AppEnv; Variables: { operator: Operator } }>;

/** [ASSUMPTION] "Silent mid-flow": the customer replied, then nothing for this long. */
export const SILENT_AFTER_MS = 4 * 60 * 60_000;

const MESSAGES: Record<string, string> = {
  BAD_REQUEST: "Invalid request",
  CONFIG_INVALID: "The console is not configured",
  UNAUTHENTICATED: "Sign in required",
  FORBIDDEN: "Not allowed",
  UNSUPPORTED_MEDIA_TYPE: "Send application/json",
  NOT_FOUND: "Not found",
  CASE_NOT_FOUND: "Case not found",
  CONVERSATION_NOT_FOUND: "Conversation not found",
  CONVERSATION_CLOSED: "This conversation is finished and cannot be taken over",
  CONVERSATION_BUSY: "The conversation is busy; try again",
  OPTED_OUT: "The customer has opted out; nothing more may be sent or booked",
  CONTACT_HOLD: "The customer asked not to be messaged until later; wait for that time, or for the customer to say they can be messaged",
  RTO_VERIFIED: "The return to origin is verified; this shipment is closed",
  HELD_BY_ANOTHER_OPERATOR: "Another operator holds this conversation",
  NOT_TAKEN_OVER: "Take over the conversation first",
  TAKEOVER_REQUIRED: "The agent is handling this conversation; take it over first",
  DUPLICATE_REQUEST: "This request was already processed",
  FORBIDDEN_PROMISE: "Messages must not mention refunds, discounts, free delivery or cashback",
  ACTION_DISABLED: "This brand does not allow that action",
  NOT_SERVICEABLE: "That pincode is not serviceable",
  SERVICEABILITY_UNKNOWN: "Serviceability could not be checked; nothing was written",
  CREDENTIAL_UNAVAILABLE: "No usable TMS credential for this case",
  CASE_SUPERSEDED: "There is a newer failed delivery for this shipment; open that case",
  OPT_OUT_LOCAL_ONLY: "The opt-out is recorded here and nothing more will be sent, but the TMS could not be told: no usable credential",
  NDR_NOT_FOUND: "The TMS has no failed delivery for this shipment",
  CHAT_NEEDS_REVIEW: "This case needs review: take over the conversation first, then create the link",
  TMS_UNAVAILABLE: "The TMS did not answer; nothing was sent. Try again",
  TMS_RATE_LIMITED: "The TMS request limit is reached; try again shortly",
  PROVIDER_UNAVAILABLE: "The language service is not configured; no chat was started",
  DEMO_OFF: "The demo console is switched off",
  OPT_OUT_NOT_RECORDED: "The opt-out could not be stored, so nothing was changed; try again now",
};

const fail = (c: Ctx, status: 400 | 401 | 403 | 404 | 409 | 415 | 422 | 429 | 503, code: string, message?: string) =>
  c.json({ error: { code, message: message ?? MESSAGES[code] ?? "Error" } }, status);

async function body<T extends z.ZodType>(c: Ctx, schema: T): Promise<z.infer<T> | Response> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    raw = undefined;
  }
  const p = schema.safeParse(raw);
  // Field names only, never values.
  return p.success ? (p.data as z.infer<T>) : fail(c, 400, "BAD_REQUEST", `Invalid or missing field(s): ${p.error.issues.map((i) => i.path.join(".") || "body").join(", ")}`);
}

const DateParam = z.string().refine(isValidCalendarDate, "date");
const RangeShape = { brandId: z.string().max(64).optional(), from: DateParam.optional(), to: DateParam.optional() };
const Bool = z.enum(["true", "false"]).transform((v) => v === "true");
const CaseQuery = z
  .object({
    ...RangeShape,
    reason: z.enum(["CUSTOMER_NOT_REACHABLE", "ADDRESS_ISSUE", "FUTURE_DELIVERY_REQUESTED", "CUSTOMER_REFUSED", "COD_NOT_READY", "UNKNOWN"]).optional(),
    status: z.enum(["open", "in_progress", "resolved", "escalated", "closed", "needs_ops_review"]).optional(),
    language: LanguageSchema.optional(),
    awb: z.string().max(64).optional(),
    escalated: Bool.optional(),
    optedOut: Bool.optional(),
    silent: Bool.optional(),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();
const MetricsQuery = z.object(RangeShape).strict();

const waitText = (seconds: number) => (seconds < 90 ? `${seconds} second${seconds === 1 ? "" : "s"}` : `${Math.ceil(seconds / 60)} minutes`);
const GUEST_LIMIT_TEXT: Record<GuestLimitError["code"], (wait: string) => string> = {
  GUEST_SESSION_LIMIT: (w) => `The limit for new demo sessions is reached. Open the demo console again in ${w}`,
  GUEST_CHANGE_LIMIT: (w) => `You have reached the limit for changes in this demo session. Nothing was changed; repeat it in ${w}. You can keep reading cases`,
  GUEST_LIMITER_UNAVAILABLE: (w) => `The demo cannot accept this right now, and nothing was changed. Try again in ${w}`,
};

/** IST calendar dates, both inclusive. */
const range = (q: { from?: string | undefined; to?: string | undefined }) => ({
  fromMs: q.from ? Date.parse(`${q.from}T00:00:00+05:30`) : undefined,
  toMs: q.to ? Date.parse(`${q.to}T00:00:00+05:30`) + 86_400_000 : undefined,
});

const LoginBody = z.object({ accessKey: z.string().max(128) }).strict();
const RevealBody = z.object({ reason: z.enum(["customer_callback", "address_correction", "complaint", "quality_review"]) }).strict();
const SendBody = z.object({ requestId: z.uuid(), text: z.string().trim().min(1).max(MAX_MESSAGE_CHARS) }).strict();
const ActionBody = z.object({ requestId: z.uuid(), action: OperatorActionSchema }).strict();

export function consoleRoutes(overrides: Partial<ServiceDeps> = {}) {
  const r = new Hono<{ Bindings: AppEnv; Variables: { operator: Operator } }>();
  const depsFor = (): ServiceDeps => ({ clock: systemClock, ...overrides });
  const log = () => createLogger(overrides.logSink, { base: { component: "console" } });

  const sessionOperator = async (c: Ctx): Promise<Operator | null> => {
    const now = depsFor().clock.now();
    const token = getCookie(c, SESSION_COOKIE);
    const claims = token ? await verifySession(c.env.OPERATOR_SESSION_SECRET!, token, now) : null;
    return claims ? operatorForSession(c.env, claims, now) : null;
  };
  /** Only guests are limited. Handed to the write paths, which call it once a change has passed every check. */
  const admitFor = (c: Ctx): Admit | undefined => {
    const op = c.get("operator");
    return isGuestId(op.id) ? () => admitGuest(c.env, op, depsFor().clock.now()) : undefined;
  };
  r.onError((e, c) => {
    if (!(e instanceof GuestLimitError)) throw e; // the app's own handler
    log().warn("guest_limited", { code: e.code, reason: e.reason });
    c.header("Cache-Control", "no-store");
    c.header("Retry-After", String(e.retryAfterSeconds));
    return fail(c, e.code === "GUEST_LIMITER_UNAVAILABLE" ? 503 : 429, e.code, GUEST_LIMIT_TEXT[e.code](waitText(e.retryAfterSeconds)));
  });

  r.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (!isSessionSecret(c.env.OPERATOR_SESSION_SECRET) || !c.env.DATA_ENCRYPTION_KEY || !c.env.IDENTITY_HMAC_KEY) return fail(c, 503, "CONFIG_INVALID");
    if (c.req.method !== "GET") {
      // CSRF: SameSite=Strict cookie, same-origin fetch metadata and a JSON content type.
      const site = c.req.header("sec-fetch-site");
      if (site && site !== "same-origin" && site !== "none") return fail(c, 403, "FORBIDDEN");
      if (!c.req.header("content-type")?.startsWith("application/json")) return fail(c, 415, "UNSUPPORTED_MEDIA_TYPE");
    }
    if (c.req.method === "POST" && (c.req.path.endsWith("/api/console/login") || c.req.path.endsWith("/api/console/guest"))) return next();
    const operator = await sessionOperator(c);
    if (!operator) return fail(c, 401, "UNAUTHENTICATED");
    c.set("operator", operator);
    await next();
  });

  const publicOperator = (o: Operator) => ({ id: o.id, displayName: o.displayName, role: o.role, ...(o.tenantId === DEMO_TENANT_ID ? { demo: true } : {}), ...(isGuestId(o.id) ? { guest: true } : {}) });
  const cookie = { httpOnly: true, secure: true, sameSite: "Strict" as const, path: "/api/console" };

  r.post("/login", async (c) => {
    const b = await body(c, LoginBody);
    if (b instanceof Response) return b;
    const hit = await operatorByAccessKey(c.env.DB, c.env.IDENTITY_HMAC_KEY!, b.accessKey);
    if (!hit) return fail(c, 401, "UNAUTHENTICATED");
    const now = depsFor().clock.now();
    const token = await signSession(c.env.OPERATOR_SESSION_SECRET!, { userId: hit.operator.id, tenantId: hit.operator.tenantId, epoch: hit.epoch, expiresAt: now + SESSION_TTL_MS });
    setCookie(c, SESSION_COOKIE, token, { ...cookie, maxAge: SESSION_TTL_MS / 1000 });
    log().info("console_login", { operator_id: hit.operator.id });
    return c.json({ operator: publicOperator(hit.operator) });
  });

  /** Demo guest. The request chooses nothing: tenant, role and identity are fixed by the server and its body is not read. */
  r.post("/guest", async (c) => {
    if (!demoEnabled(c.env)) return fail(c, 404, "DEMO_OFF");
    const current = await sessionOperator(c);
    if (current) return c.json({ operator: publicOperator(current) }); // never replaces a real operator's session
    const now = depsFor().clock.now();
    const permit = await admitGuestSession(c.env, c.req.header("cf-connecting-ip"), now);
    const guest = await createGuest(c.env, now).catch(async (e: unknown) => {
      await permit.refund();
      throw e;
    });
    const token = await signSession(c.env.OPERATOR_SESSION_SECRET!, { userId: guest.id, tenantId: guest.tenantId, epoch: 0, expiresAt: now + GUEST_TTL_MS });
    setCookie(c, SESSION_COOKIE, token, { ...cookie, maxAge: GUEST_TTL_MS / 1000 });
    log().info("console_guest_started", { operator_id: guest.id });
    return c.json({ operator: publicOperator(guest) });
  });

  r.post("/logout", async (c) => {
    await revokeSessions(c.env.DB, c.get("operator"));
    deleteCookie(c, SESSION_COOKIE, cookie);
    return c.json({ ok: true });
  });

  r.get("/me", (c) => c.json({ operator: publicOperator(c.get("operator")) }));
  r.get("/brands", async (c) => c.json({ brands: await listBrands(c.env.DB, c.get("operator").tenantId) }));

  r.get("/cases", async (c) => {
    const q = CaseQuery.safeParse(c.req.query());
    if (!q.success) return fail(c, 400, "BAD_REQUEST", `Invalid query parameter(s): ${q.error.issues.map((i) => i.path.join(".") || "query").join(", ")}`);
    const { page, pageSize, silent, from, to, ...rest } = q.data;
    const filters: CaseFilters = { ...rest, ...range({ from, to }), silentBefore: silent ? depsFor().clock.now() - SILENT_AFTER_MS : undefined };
    const res = await listCases(c.env.DB, c.get("operator").tenantId, filters, page, pageSize);
    return c.json({ ...res, page, pageSize });
  });

  r.get("/cases/:caseId", async (c) => {
    const row = await getCase(c.env.DB, c.get("operator").tenantId, c.req.param("caseId"));
    return row ? c.json(await caseView(c.env, c.get("operator"), row, true, depsFor().clock.now())) : fail(c, 404, "CASE_NOT_FOUND");
  });

  r.post("/cases/:caseId/reveal", async (c) => {
    const op = c.get("operator");
    if (op.role !== "ops_lead" && op.role !== "admin") return fail(c, 403, "FORBIDDEN");
    const b = await body(c, RevealBody);
    if (b instanceof Response) return b;
    const row = await getCase(c.env.DB, op.tenantId, c.req.param("caseId"));
    if (!row) return fail(c, 404, "CASE_NOT_FOUND");
    // Audit first: if it cannot be recorded, nothing is revealed.
    await auditStmt(c.env.DB, { tenantId: op.tenantId, actorId: op.id, action: "console.pii_reveal", targetType: "case", targetId: row.id, detail: { reason: b.reason }, at: depsFor().clock.now() }).run();
    return c.json(await caseView(c.env, op, row, false, depsFor().clock.now()));
  });

  r.post("/cases/:caseId/actions", async (c) => {
    const b = await body(c, ActionBody);
    if (b instanceof Response) return b;
    const res = await operatorAction(c.env, depsFor(), c.get("operator"), c.req.param("caseId"), b.action, b.requestId, admitFor(c));
    if (!res.ok) return fail(c, res.status, res.code);
    const { outcome, actionType, code, actionId, reconciled, paymentLink, unresolved } = res.result;
    log().info("console_action", { operator_id: c.get("operator").id, action_type: actionType, outcome, code: code ?? null });
    return c.json({ outcome, actionType, code: code ?? null, actionId: actionId ?? null, reconciled: reconciled ?? false, unresolved: unresolved ?? false, paymentLink: paymentLink ?? null });
  });

  r.post("/conversations/:id/takeover", async (c) => {
    const op = c.get("operator");
    const id = c.req.param("id");
    const repo = new ConversationRepository(c.env.DB, c.env.DATA_ENCRYPTION_KEY!);
    const check = () => takeoverCheck(c.env.DB, repo, op.tenantId, id, op.id);
    let { conv, blocked } = await check();
    if (blocked === "HELD_BY_ANOTHER_OPERATOR" && (await releaseIfGuestGone(c.env, depsFor(), conv))) ({ conv, blocked } = await check());
    if (blocked) return fail(c, blocked === "CONVERSATION_NOT_FOUND" ? 404 : 409, blocked);
    if (conv?.state === "human_takeover") return c.json({ ok: true }); // already theirs: nothing to change
    const permit = await admitFor(c)?.();
    if (await takeoverConversation(c.env, depsFor(), op.tenantId, id, op.id)) return c.json({ ok: true });
    await permit?.refund();
    // Lost a race between the check and the update: say why from the current state.
    return fail(c, 409, (await check()).blocked ?? "CONVERSATION_BUSY");
  });

  r.post("/conversations/:id/release", async (c) => {
    const op = c.get("operator");
    const id = c.req.param("id");
    const conv = await new ConversationRepository(c.env.DB, c.env.DATA_ENCRYPTION_KEY!).get(op.tenantId, id);
    if (!conv) return fail(c, 404, "CONVERSATION_NOT_FOUND");
    if (conv.state !== "human_takeover" || conv.takeover_operator_id !== op.id) return fail(c, 409, "NOT_TAKEN_OVER");
    const permit = await admitFor(c)?.();
    if (!(await releaseConversation(c.env, depsFor(), op.tenantId, id, op.id))) {
      await permit?.refund();
      return fail(c, 409, "NOT_TAKEN_OVER");
    }
    return c.json({ ok: true });
  });

  // M6: a link acts as the customer and shows the chat unmasked, so it needs the reveal roles.
  const linkRefusal = (c: Ctx) => {
    const { role } = c.get("operator");
    if (role !== "ops_lead" && role !== "admin") return fail(c, 403, "FORBIDDEN");
    return isBase64Key32(c.env.CHAT_LINK_SECRET) ? null : fail(c, 503, "CONFIG_INVALID");
  };
  const issueLink = async (c: Ctx, conversationId: string) => {
    const op = c.get("operator");
    const now = depsFor().clock.now();
    const expiresAt = now + DEFAULT_CHAT_LINK_TTL_MS;
    const token = await createChatLink(c.env.CHAT_LINK_SECRET!, { tenantId: op.tenantId, conversationId }, expiresAt);
    // Audit first: a link that cannot be recorded is not handed out. The token is never stored or logged.
    await auditStmt(c.env.DB, { tenantId: op.tenantId, actorId: op.id, action: "console.chat_link_issued", targetType: "conversation", targetId: conversationId, detail: { expires_at: expiresAt }, at: now }).run();
    return { path: chatLinkPath(token), expiresAt };
  };

  r.post("/conversations/:id/link", async (c) => {
    const refused = linkRefusal(c);
    if (refused) return refused;
    const conv = await new ConversationRepository(c.env.DB, c.env.DATA_ENCRYPTION_KEY!).get(c.get("operator").tenantId, c.req.param("id"));
    return conv ? c.json(await issueLink(c, conv.id)) : fail(c, 404, "CONVERSATION_NOT_FOUND");
  });

  /** Starts the case's customer chat (or finds the one it has) and returns its link. Sends nothing itself. */
  r.post("/cases/:caseId/chat", async (c) => {
    const refused = linkRefusal(c);
    if (refused) return refused;
    const res = await startCaseChat(c.env, depsFor(), c.get("operator"), c.req.param("caseId"));
    if (!res.ok) return fail(c, res.status, res.code);
    return c.json({ conversationId: res.conversationId, started: res.started, ...(await issueLink(c, res.conversationId)) });
  });

  r.post("/conversations/:id/messages", async (c) => {
    const b = await body(c, SendBody);
    if (b instanceof Response) return b;
    const op = c.get("operator");
    const res = await operatorSend(c.env, depsFor(), op.tenantId, c.req.param("id"), op.id, b.text, b.requestId, admitFor(c));
    if (res.ok) return c.json({ messageId: res.messageId });
    const status = res.code === "CONVERSATION_NOT_FOUND" ? 404 : res.code === "FORBIDDEN_PROMISE" ? 422 : res.code === "CONFIG_INVALID" ? 503 : 409;
    return fail(c, status, res.code);
  });

  r.get("/metrics", async (c) => {
    const q = MetricsQuery.safeParse(c.req.query());
    if (!q.success) return fail(c, 400, "BAD_REQUEST");
    const now = depsFor().clock.now();
    const f = await metricFacts(c.env.DB, c.env.DATA_ENCRYPTION_KEY!, c.get("operator").tenantId, { brandId: q.data.brandId, ...range(q.data) });
    return c.json({ range: { from: q.data.from ?? null, to: q.data.to ?? null }, metrics: computeMetrics(f.facts, { today: istDate(now), costMicroUsd: f.costMicroUsd }) });
  });

  r.all("*", (c) => fail(c, 404, "NOT_FOUND"));
  return r;
}

// ---------------------------------------------------------------- case view

/** Conversations whose free text may be an address: inbound text and address readbacks are withheld when masked. */
function collectsAddress(row: CaseDetailRow, conv: ConversationRow, addressAction: boolean): boolean {
  const f = JSON.parse(conv.collected_fields_json) as Record<string, unknown>;
  return (
    addressAction || row.reason_code === "ADDRESS_ISSUE" || conv.awaiting_field !== null || conv.workflow_stage === "address_update" || f.line1 === true || f.landmark === true || f.pincode === true
  );
}

async function caseView(env: AppEnv, op: Operator, row: CaseDetailRow, masked: boolean, now: number) {
  const dataKey = env.DATA_ENCRYPTION_KEY!;
  const t = op.tenantId;
  const repo = new ConversationRepository(env.DB, dataKey);
  const name = row.name_ct ? await decryptField(dataKey, row.name_ct, `customer.name:${t}:${row.customer_id}`) : null;
  const phone = row.phone_ct ? await decryptField(dataKey, row.phone_ct, `customer_identifier.value:${t}:${row.identifier_id}`) : null;
  const address = row.address_ct
    ? (JSON.parse(await decryptField(dataKey, row.address_ct, `shipment.address:${t}:${row.shipment_id}`)) as { line1?: string; landmark?: string | null; city?: string; pincode?: string })
    : null;

  const ledger = new D1ActionLedger(env.DB, dataKey);
  const contact = { tenantId: t, brandId: row.brand_id, contactHmac: row.phone_hmac ?? "", shipmentId: row.shipment_id };
  // One round trip, and one consistent picture: D1 answers one request at a time, so many small ones block everybody.
  const [actionRows, convRows, messageRows, scope, preferences, timeline] = (
    await env.DB.batch<unknown>([
      ledger.recentStmt(t, row.shipment_id, 15),
      ...repo.recentStmts(t, row.id, 3),
      new D1SuppressionStore(env.DB, systemClock).scopeStmt(contact),
      new D1ContactPreferences(env.DB).currentStmt(contact, now),
      timelineOf(env.DB, t, row.shipment_id),
    ])
  ).map((r) => r.results) as [unknown[], ConversationRow[], MessageRow[], { scope: "contact" | "shipment" }[], PreferenceRow[], unknown[]];
  const records = (await ledger.records(actionRows)).reverse();

  // Every value known for this case, so none of them survives masking.
  const known: string[] = [name ?? "", phone ?? "", address?.line1 ?? "", address?.landmark ?? "", address?.pincode ?? ""];
  for (const a of records) if (a.actionType === "address_update") known.push(...["line1", "landmark", "pincode"].map((k) => String(a.payload[k] ?? "")));

  const conversations = [];
  for (const conv of convRows.reverse()) {
    const state = await repo.decryptState(conv);
    const customer = await repo.decryptCustomer(conv);
    const draft = state?.draftAddress;
    const pending = state?.pending?.payload ?? {};
    const sensitive = [
      ...known,
      customer?.name ?? "",
      customer?.phone ?? "",
      draft?.line1 ?? "",
      draft?.landmark ?? "",
      draft?.pincode ?? "",
      String(pending.line1 ?? ""),
      String(pending.landmark ?? ""),
      String(pending.pincode ?? ""),
    ];
    const addressy = collectsAddress(row, conv, records.some((a) => a.actionType === "address_update"));
    conversations.push({
      id: conv.id,
      channel: conv.channel,
      state: conv.state,
      language: conv.language,
      takeoverBy: conv.takeover_operator_id,
      reminderStatus: conv.reminder_status,
      confirmationStatus: conv.confirmation_status,
      collectedFields: JSON.parse(conv.collected_fields_json) as Record<string, unknown>,
      messages: (await repo.readMessages(t, conv.id, messageRows.filter((m) => m.conversation_id === conv.id))).map((m) => ({
        id: m.id,
        direction: m.direction,
        sender: m.sender,
        at: m.createdAt,
        text: masked ? maskMessage(m.text, sensitive, addressy && (m.direction === "inbound" || isAddressReadback(m.text))) : m.text,
      })),
    });
  }

  return {
    case: {
      id: row.id,
      awb: row.awb,
      brandId: row.brand_id,
      brand: row.brand,
      reason: row.reason_code,
      status: row.status,
      outcome: row.outcome,
      attemptNo: row.attempt_no,
      attemptedAt: row.attempted_at,
      eligibilityCode: row.eligibility_code,
      createdAt: row.created_at,
    },
    shipment: {
      status: row.shipment_status,
      paymentMode: row.payment_mode,
      codAmount: row.cod_amount,
      nextAttempt: row.next_attempt_date ? { date: row.next_attempt_date, slot: row.next_attempt_slot } : null,
      optedOut: !!row.opted_out,
      // 'shipment': this shipment only, not the customer (no phone on record, or an evaluator tenant).
      optOutScope: scope[0]?.scope ?? null,
      contact: readPreferences(preferences),
      rtoVerifiedAt: row.rto_verified_at,
      lastReadAt: row.last_read_at,
    },
    customer: {
      masked,
      name: name && (masked ? maskName(name) : name),
      phone: phone && (masked ? maskPhone(phone) : phone),
      address: address && {
        line1: masked ? "[hidden]" : (address.line1 ?? null),
        landmark: address.landmark ? (masked ? "[hidden]" : address.landmark) : null,
        city: address.city ?? null,
        pincode: address.pincode ? (masked ? maskPincode(address.pincode) : address.pincode) : null,
      },
    },
    conversations,
    actions: records.map((a) => ({
      id: a.id,
      actionType: a.actionType,
      status: a.status,
      createdBy: a.createdBy,
      attempts: a.attempts,
      errorCode: a.lastErrorCode,
      reviewReason: a.reviewReason,
      date: typeof a.payload.date === "string" ? a.payload.date : null,
      slot: typeof a.payload.slot === "string" ? a.payload.slot : null,
      verifiedFields: a.verification?.checkedFields ?? [],
      mismatchedFields: a.verification?.mismatchedFields ?? [],
      createdAt: a.createdAt,
    })),
    timeline: readTimeline(timeline),
  };
}
