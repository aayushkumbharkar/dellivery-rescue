/**
 * Minimal deterministic conversation engine (Stage 1 baseline).
 *
 *   inbound text
 *     -> deterministic overrides (standalone STOP, NL opt-out, contact preference, pending yes/no)
 *     -> local privacy extraction (D-1)  -> sanitized text
 *     -> LlmGateway (mock in Stage 1)    -> RecoveryProposal (intent; day/slot only as a fallback)
 *     -> deterministic checks on that intent (intent.ts): discount/refund demands, abuse vs opt-out, handoff
 *     -> explicit day/slot words resolved locally (temporal.ts); ambiguous ones are asked, never guessed
 *     -> deterministic policy (dates, Sunday, pincode, enabled actions)
 *     -> ONE concise yes/no readback     -> on "yes": ActionExecutor (verified write)
 *     -> templates render personal details locally
 *
 * The model never decides an action; it proposes an intent. Nothing reaches the
 * TMS except through ActionExecutor. Suppressed conversations send nothing.
 *
 * EngineState holds draft address values (PII). In production it is persisted
 * encrypted (conversations.state_ct) and never logged.
 */
import { classifySanitized } from "../../ai/mock-provider";
import type { LlmGateway } from "../../ai/gateway";
import type { BrandConfig } from "../../shared/contracts/brand";
import type {
  ActionType,
  ConversationStateName,
  DayRef,
  Intent,
  Language,
  ProtectedCustomer,
  TenantKind,
} from "../../shared/contracts/domain";
import type { ReasonCode, Slot } from "../../shared/contracts/tms";
import type { TmsPort } from "../../tms/port";
import type { ActionExecutor, ExecuteResult } from "../ledger/executor";
import { resolveOptOutScope, type SuppressionStore } from "../optout/scope";
import { planReattemptDate } from "../policy/reattempt";
import { readContactPreferences, type AskedWish, type ContactPreference } from "../policy/contact-preference";
import { isOptOutMessage, isStandaloneStop, stopIsUnclear } from "../policy/stop";
import { extractSensitive, type CapturableField } from "../privacy/extract";
import type { Clock } from "../time/ist";
import { readConcession } from "./concession";
import { confirmationOf } from "./confirm";
import { resolveIntent, type IntentTrace } from "./intent";
import { detectLanguage } from "./language";
import { T } from "./templates";
import { readTemporal, type FieldReading, type TemporalReading } from "./temporal";

/** Outcome categories, aligned with the gold label set. */
export type OutcomeCategory =
  | "reattempt"
  | "address_update"
  | "prepaid"
  | "rto"
  | "opt_out"
  | "close_politely"
  | "redirect"
  | "no_promise"
  | "escalate"
  | "clarify"
  | "none";

export interface EngineContext {
  conversationRef: string;
  tenantId: string;
  tenantKind: TenantKind;
  evalApiEnabled: boolean;
  brandId: string;
  brandName: string;
  shipmentId: string;
  awb: string;
  caseId: string | null;
  reasonCode: ReasonCode;
  customer: ProtectedCustomer;
  contactHmac: string;
  preferredLanguage: Language | null;
  /** When this turn began; see NewAction.requestedAt. */
  requestedAt?: number;
}

export interface EngineDeps {
  gateway: LlmGateway;
  executor: ActionExecutor;
  tms: Pick<TmsPort, "getPincode">;
  suppression: SuppressionStore;
  clock: Clock;
  config: BrandConfig;
}

export interface PendingAction {
  actionType: ActionType;
  payload: Record<string, unknown>;
  category: OutcomeCategory;
}

export interface EngineState {
  status: ConversationStateName;
  language: Language;
  pending: PendingAction | null;
  awaitingField: CapturableField | null;
  draftAddress: { line1: string | null; landmark: string | null; pincode: string | null };
  partialReattempt: { dayRef: DayRef | null; slot: Slot | null } | null;
  invalidFieldAttempts: number;
  /** What our last reply asked about a contact preference; its answer may be a bare "5 pm". Absent: nothing. */
  asked?: AskedWish | null;
  /** Outcome the conversation is heading to (for eval scoring); never shown to customers. */
  category: OutcomeCategory;
}

/** deterministic: explicit words; model: unrecognised, interpreted by the model; carried: from an earlier turn; clarify: ambiguous, asked. */
export type TemporalSource = "deterministic" | "model" | "carried" | "clarify" | "none";

/** How a reattempt turn's day and slot were decided. Enum labels only; used by the evaluation, never persisted or logged. */
export interface TemporalTrace {
  /** The model's raw proposal (null when the provider failed). */
  model: { dayRef: DayRef | null; slot: Slot | null } | null;
  final: { dayRef: DayRef | null; slot: Slot | null };
  source: { day: TemporalSource; slot: TemporalSource };
}

export interface TurnTrace {
  intent: Intent | null;
  category: OutcomeCategory;
  execution: ExecuteResult | null;
  llm: "ok" | "skipped_withheld" | "blocked_privacy" | "invalid_output" | "provider_error" | "not_called";
  temporal?: TemporalTrace;
  /** The model's raw intent and what the engine acted on. Set on every turn that reached the model. */
  decision?: IntentTrace;
}

export interface TurnResult {
  state: EngineState;
  messages: string[];
  trace: TurnTrace;
}

const TERMINAL: ReadonlySet<ConversationStateName> = new Set(["opted_out", "closed_polite", "verified_closed", "escalated"]);
/** Stage 3: cases that never get automated messages (closed/RTO/opted out at the TMS, or quarantined for Ops). */
const SILENT: ReadonlySet<ConversationStateName> = new Set(["ineligible", "needs_ops_review"]);

const ACTION_ENABLED_KEY: Partial<Record<ActionType, keyof BrandConfig["enabledActions"]>> = {
  reattempt: "reattempt",
  address_update: "address_update",
  payment_mode: "payment_mode",
  rto: "rto",
};

/**
 * D4-4 (revised). Explicit words win; an ambiguous field is left empty so the engine asks (the model and
 * any earlier value are ignored for it). Otherwise an earlier answer stands, but if this turn seems to name
 * another day or time (seen by the rules or by the model) we ask instead of picking one. A bare answer
 * ("tomorrow") leaves the model nothing to interpret, so its disagreement is ignored. The model fills only
 * what is left.
 */
function resolveTemporal(read: TemporalReading, model: TemporalTrace["model"], earlier: EngineState["partialReattempt"]): TemporalTrace {
  const pick = <V extends DayRef | Slot>(r: FieldReading<V>, proposed: V | null, stored: V | null): { value: V | null; source: TemporalSource } => {
    if (r.kind === "explicit") return { value: r.value, source: "deterministic" };
    if (r.kind === "ambiguous" || (stored && (r.other || (!read.bare && proposed && proposed !== stored)))) return { value: null, source: "clarify" };
    if (stored) return { value: stored, source: "carried" };
    return proposed ? { value: proposed, source: "model" } : { value: null, source: "none" };
  };
  const day = pick<DayRef>(read.day, !model || model.dayRef === "unspecified" ? null : model.dayRef, earlier?.dayRef ?? null);
  const slot = pick<Slot>(read.slot, model?.slot ?? null, earlier?.slot ?? null);
  return { model, final: { dayRef: day.value, slot: slot.value }, source: { day: day.source, slot: slot.source } };
}

export class ConversationEngine {
  constructor(private readonly deps: EngineDeps) {}

  async open(ctx: EngineContext): Promise<TurnResult> {
    const language = ctx.preferredLanguage && this.deps.config.supportedLanguages.includes(ctx.preferredLanguage) ? ctx.preferredLanguage : "en";
    const state: EngineState = {
      status: "awaiting_reply",
      language,
      pending: null,
      awaitingField: null,
      draftAddress: { line1: null, landmark: null, pincode: null },
      partialReattempt: null,
      invalidFieldAttempts: 0,
      category: "none",
    };
    if (await this.suppressed(ctx)) {
      return { state: { ...state, status: "opted_out", category: "opt_out" }, messages: [], trace: trace(null, "opt_out") };
    }
    return { state, messages: [T.opener(language, ctx.brandName, ctx.reasonCode)], trace: trace(null, "none") };
  }

  private async suppressed(ctx: EngineContext): Promise<boolean> {
    return await this.deps.suppression.isSuppressed({ tenantId: ctx.tenantId, brandId: ctx.brandId, contactHmac: ctx.contactHmac, shipmentId: ctx.shipmentId });
  }

  async handle(ctx: EngineContext, prev: EngineState, text: string): Promise<TurnResult> {
    const decided: { trace?: IntentTrace } = {};
    const r = await this.handleTurn(ctx, prev, text, decided);
    return decided.trace ? { ...r, trace: { ...r.trace, decision: decided.trace } } : r;
  }

  private async handleTurn(ctx: EngineContext, prev: EngineState, text: string, decided: { trace?: IntentTrace }, isRest = false): Promise<TurnResult> {
    const state: EngineState = structuredClone(prev);
    // A reply to a field question (an address line, a PIN) is data, not a language signal.
    const detected = state.awaitingField === null ? detectLanguage(text) : null;
    if (detected && this.deps.config.supportedLanguages.includes(detected)) state.language = detected;
    const lang = state.language;
    if (!isRest) state.asked = null;
    const reply = (msgs: string[], t: TurnTrace): TurnResult => ({ state, messages: msgs, trace: t });

    // Suppression and terminal states: no outbound messages beyond what the state allows.
    if (SILENT.has(state.status)) return reply([], trace(null, state.category));
    if (state.status === "opted_out" || (await this.suppressed(ctx))) {
      state.status = "opted_out";
      return reply([], trace(null, "opt_out"));
    }
    if (state.status === "human_takeover") return reply([], trace(null, state.category));
    // Decided on the whole message only: what is left beside a preference ("Stop, don't call me") is no command.
    const optOut = !isRest && isOptOutMessage(text, { addressField: state.awaitingField !== null });
    // No-call and not-until-later wishes are acknowledged; the rest of the message is a turn of its own.
    // (The caller stores the preferences.)
    const wishes = optOut || isRest ? null : readContactPreferences(text, this.deps.clock.now(), { addressField: state.awaitingField !== null, asked: prev.asked ?? null });
    /** The pending readback once more, so that the next "ok" answers it and not what we say now. */
    const again = state.status === "awaiting_confirmation" && state.pending ? [readbackText(lang, state.pending)] : [];
    if (wishes) {
      const acks = wishes.preferences.map((p) => acknowledged(lang, p));
      // A "yes" beside a wish is not a bare confirmation: the readback is asked again. A "no" is a real
      // answer and cancels it.
      if (wishes.rest === null || confirmationOf(wishes.rest) === "yes") {
        // With a readback after it, "tomorrow evening" is about the delivery, not about our question.
        const question = wishes.preferences.findLast((p) => p.kind === "frequency" ? p.code === "unclear" : p.kind === "hold" && p.until === null);
        if (question && again.length === 0) state.asked = question.kind === "hold" ? "hold_end" : "frequency";
        return reply([...acks, ...again], trace(null, state.category));
      }
      const r = await this.handleTurn(ctx, state, wishes.rest, decided, true);
      return { ...r, messages: [...acks, ...r.messages] };
    }
    // Perhaps a wish to stop, perhaps a place: asked, and nothing else changes (owner decision 4).
    if (!optOut && stopIsUnclear(text, { addressField: state.awaitingField !== null })) return reply([T.stopUnclear(lang), ...again], trace(null, "clarify"));
    if (TERMINAL.has(state.status)) {
      // A repeated/duplicate "yes" after completion is acknowledged silently: never a second write.
      if (confirmationOf(text) !== null) return reply([], trace(null, state.category));
      return reply([T.handoff(lang)], trace(null, state.category));
    }

    // 1. Opt-out (deterministic, before anything else; D-2).
    if (optOut) {
      return this.optOut(ctx, state, isStandaloneStop(text) ? "opt_out_command" : "opt_out_natural_language");
    }

    // Address values the customer gave earlier; the pending readback may be the only place left that holds them.
    const pendingAddress = state.pending?.actionType === "address_update" ? (state.pending.payload as { line1?: string; landmark?: string; pincode?: string }) : null;
    const givenAddress = { line1: pendingAddress?.line1 ?? state.draftAddress.line1, landmark: pendingAddress?.landmark ?? state.draftAddress.landmark, pincode: pendingAddress?.pincode ?? state.draftAddress.pincode };

    // 2. Pending readback: bare yes / no.
    if (state.status === "awaiting_confirmation" && state.pending) {
      const c = confirmationOf(text);
      if (c === "yes") return this.execute(ctx, state);
      if (c === "no") {
        state.pending = null;
        state.status = "awaiting_reply";
        return reply([T.askWhatToChange(lang)], trace("confirm_no", "clarify"));
      }
      // Anything else is a fresh request that replaces the pending readback.
      state.pending = null;
      state.status = "awaiting_reply";
    }

    // 3. Local sensitive-data extraction.
    const k = ctx.customer;
    const ex = extractSensitive(text, {
      awaitingField: state.awaitingField,
      knownValues: { name: k.name, phone: k.phone, line1: k.address.line1, landmark: k.address.landmark, city: k.address.city, pincode: k.address.pincode },
      givenAddress,
    });

    if (ex.fieldCapture && readConcession(text) === "request") {
      // "Give me a refund" in answer to an address question is not an address line.
      state.awaitingField = null;
      state.status = "awaiting_reply";
      state.category = "no_promise";
      return reply([T.noPromise(lang)], { intent: "discount_demand", category: "no_promise", execution: null, llm: "not_called" });
    }
    if (ex.fieldCapture) return this.captureField(ctx, state, ex.fieldCapture.field, ex.fieldCapture.value);

    // 4. Intent from the model over sanitized text only.
    const sensitiveValues = [k.name, k.phone, k.address.line1, k.address.landmark ?? "", k.address.city, k.address.pincode, ...[...ex.vault.values()].map((v) => v.value)].filter(
      (v) => v.length >= 3,
    );
    const g = await this.deps.gateway.propose({
      conversationRef: ctx.conversationRef,
      reasonCode: ctx.reasonCode,
      state: state.status,
      languageHint: lang,
      sanitizedText: ex.sanitizedText,
      withheld: ex.requiresStructuredCapture,
      sensitiveValues,
    });

    if (g.kind === "skipped_withheld") {
      // Address-like text we could not parse with certainty: ask for structured fields.
      state.draftAddress = { line1: null, landmark: null, pincode: null };
      return this.askNextAddressField(state, "skipped_withheld");
    }
    let intent: Intent;
    if (g.kind === "ok") {
      intent = g.proposal.intent;
    } else if (g.kind === "blocked_privacy") {
      return reply([T.handoff(lang)], { ...trace(null, "escalate"), llm: g.kind });
    } else {
      // Provider unavailable or invalid: deterministic local baseline over the SANITIZED text.
      // Day and slot come from readTemporal alone: there is no model value to fall back to.
      ({ intent } = classifySanitized(ex.sanitizedText));
    }
    const llm = g.kind;
    const read = readTemporal(ex.sanitizedText, this.deps.clock.now());
    const temporal = resolveTemporal(read, g.kind === "ok" ? { dayRef: g.proposal.dayRef, slot: g.proposal.slot } : null, state.partialReattempt);

    const checked = resolveIntent(ex.sanitizedText, intent, {
      concession: readConcession(ex.sanitizedText),
      explicitDay: read.day.kind === "explicit",
      explicitAddress: ex.address.confidence === "high",
      alreadyRedirected: state.category === "redirect",
    });
    decided.trace = { model: g.kind === "ok" ? intent : null, final: checked.intent, rule: checked.rule };
    intent = checked.intent;

    switch (intent) {
      case "reattempt":
        return this.planReattempt(state, temporal, llm);
      case "address_update": {
        if (ex.address.confidence === "high") {
          state.draftAddress = { line1: ex.address.line1, landmark: ex.address.landmark, pincode: ex.address.pincode };
          return this.afterAddressDraft(ctx, state, llm);
        }
        state.draftAddress = { line1: null, landmark: null, pincode: null };
        return this.askNextAddressField(state, llm);
      }
      case "prepaid":
        return this.readback(state, { actionType: "payment_mode", payload: { mode: "prepaid" }, category: "prepaid" }, T.readbackPrepaid(lang), intent, llm);
      case "rto_not_ordered":
      case "rto_not_wanted":
        return this.readback(
          state,
          { actionType: "rto", payload: { reason: intent === "rto_not_ordered" ? "Customer says not ordered" : "Customer no longer wants the order" }, category: "rto" },
          T.readbackRto(lang),
          intent,
          llm,
        );
      case "abuse":
        state.status = "closed_polite";
        state.category = "close_politely";
        return reply([T.closePolitely(lang)], { intent, category: "close_politely", execution: null, llm });
      case "off_topic":
        state.category = "redirect";
        return reply([T.redirect(lang)], { intent, category: "redirect", execution: null, llm });
      case "discount_demand":
        state.category = "no_promise";
        return reply([T.noPromise(lang)], { intent, category: "no_promise", execution: null, llm });
      case "human_request":
        state.status = "escalated";
        state.category = "escalate";
        return reply([T.handoff(lang)], { intent, category: "escalate", execution: null, llm });
      default:
        // An answer to our day/time question whose intent the model could not tell.
        if (state.partialReattempt && [temporal.source.day, temporal.source.slot].some((x) => x !== "carried" && x !== "none")) return this.planReattempt(state, temporal, llm);
        return reply([T.redirect(lang)], { intent, category: "clarify", execution: null, llm });
    }
  }

  /**
   * The structured address form: every field in one turn, with no gateway or model call. The same
   * pincode and serviceability checks and the same single readback as typed capture.
   */
  async submitAddress(ctx: EngineContext, prev: EngineState, fields: Partial<Record<CapturableField, string | undefined>>): Promise<TurnResult> {
    const state: EngineState = structuredClone(prev);
    if (state.status === "opted_out" || (await this.suppressed(ctx))) {
      state.status = "opted_out";
      return { state, messages: [], trace: trace(null, "opt_out") };
    }
    // Values already captured count only while the engine is still collecting.
    const kept = state.status === "collecting_fields" ? state.draftAddress : { line1: null, landmark: null, pincode: null };
    state.draftAddress = { line1: fields.line1 ?? kept.line1, landmark: fields.landmark ?? kept.landmark, pincode: fields.pincode ?? kept.pincode };
    state.pending = null;
    state.partialReattempt = null;
    state.awaitingField = null;
    state.status = "awaiting_reply";
    const res = await this.afterAddressDraft(ctx, state, "not_called");
    return { ...res, trace: { ...res.trace, intent: "address_update" } };
  }

  private planReattempt(state: EngineState, temporal: TemporalTrace, llm: TurnTrace["llm"]): TurnResult {
    const r = this.planResolvedReattempt(state, temporal.final, llm);
    return { ...r, trace: { ...r.trace, temporal } };
  }

  private planResolvedReattempt(state: EngineState, merged: TemporalTrace["final"], llm: TurnTrace["llm"]): TurnResult {
    const lang = state.language;
    state.category = "reattempt";
    if (!merged.dayRef || !merged.slot) {
      state.partialReattempt = merged;
      state.status = "awaiting_reply";
      return { state, messages: [!merged.dayRef ? T.askDay(lang) : T.askSlot(lang)], trace: { intent: "reattempt", category: "reattempt", execution: null, llm } };
    }
    state.partialReattempt = null;
    const plan = planReattemptDate(merged.dayRef, this.deps.clock.now());
    if (!plan.proposed) {
      state.status = "escalated";
      return { state, messages: [T.handoff(lang)], trace: { intent: "reattempt", category: "escalate", execution: null, llm } };
    }
    const msg = plan.adjusted
      ? T.readbackReattemptAdjusted(lang, plan.requested!, plan.proposed, merged.slot)
      : T.readbackReattempt(lang, plan.proposed, merged.slot);
    return this.readback(
      state,
      { actionType: "reattempt", payload: { date: plan.proposed, slot: merged.slot, note: "Customer confirmed via chat" }, category: "reattempt" },
      msg,
      "reattempt",
      llm,
    );
  }

  private readback(state: EngineState, pending: PendingAction, msg: string, intent: Intent, llm: TurnTrace["llm"]): TurnResult {
    const key = ACTION_ENABLED_KEY[pending.actionType];
    state.category = pending.category;
    if (key && !this.deps.config.enabledActions[key]) {
      state.status = "escalated";
      return { state, messages: [T.actionDisabled(state.language)], trace: { intent, category: "escalate", execution: null, llm } };
    }
    state.pending = pending;
    state.awaitingField = null;
    state.status = "awaiting_confirmation";
    return { state, messages: [msg], trace: { intent, category: pending.category, execution: null, llm } };
  }

  private askNextAddressField(state: EngineState, llm: TurnTrace["llm"]): TurnResult {
    const lang = state.language;
    state.category = "address_update";
    state.status = "collecting_fields";
    const d = state.draftAddress;
    const field: CapturableField = !d.line1 ? "line1" : !d.landmark ? "landmark" : "pincode";
    state.awaitingField = field;
    const msg = field === "line1" ? T.askLine1(lang) : field === "landmark" ? T.askLandmark(lang) : T.askPincode(lang);
    return { state, messages: [msg], trace: { intent: "address_update", category: "address_update", execution: null, llm } };
  }

  private async captureField(ctx: EngineContext, state: EngineState, field: CapturableField, value: string): Promise<TurnResult> {
    state.draftAddress[field] = value;
    state.awaitingField = null;
    return this.afterAddressDraft(ctx, state, "not_called");
  }

  /** Validate the draft (pincode syntax + serviceability) and read it back, or ask for what is missing. */
  private async afterAddressDraft(ctx: EngineContext, state: EngineState, llm: TurnTrace["llm"]): Promise<TurnResult> {
    const lang = state.language;
    const d = state.draftAddress;
    state.category = "address_update";
    if (!d.line1 || !d.landmark) return this.askNextAddressField(state, llm);
    const fieldRetry = (msg: string): TurnResult => {
      state.invalidFieldAttempts += 1;
      if (state.invalidFieldAttempts > this.deps.config.maxInvalidFieldAttempts) {
        state.status = "escalated";
        state.awaitingField = null;
        return { state, messages: [T.handoff(lang)], trace: { intent: "address_update", category: "escalate", execution: null, llm } };
      }
      d.pincode = null;
      state.status = "collecting_fields";
      state.awaitingField = "pincode";
      return { state, messages: [msg], trace: { intent: "address_update", category: "address_update", execution: null, llm } };
    };
    if (!d.pincode) return this.askNextAddressField(state, llm);
    if (!/^\d{6}$/.test(d.pincode)) return fieldRetry(T.invalidPincode(lang));
    const svc = await this.deps.tms.getPincode(d.pincode);
    if (svc.kind === "ok" && (!svc.value.valid || !svc.value.serviceable)) {
      return fieldRetry(svc.value.valid ? T.unserviceablePincode(lang) : T.invalidPincode(lang));
    }
    // Contract §5: only an explicit `serviceable: true` permits the write. Unknown -> no write, Ops review.
    if (svc.kind !== "ok") {
      state.status = "escalated";
      state.awaitingField = null;
      return { state, messages: [T.handoff(lang)], trace: { intent: "address_update", category: "escalate", execution: null, llm } };
    }
    const address = { line1: d.line1, landmark: d.landmark, city: ctx.customer.address.city, pincode: d.pincode };
    return this.readback(state, { actionType: "address_update", payload: address, category: "address_update" }, T.readbackAddress(lang, address), "address_update", llm);
  }

  private async execute(ctx: EngineContext, state: EngineState): Promise<TurnResult> {
    const lang = state.language;
    const p = state.pending!;
    state.status = "executing";
    const r = await this.deps.executor.execute({
      tenantId: ctx.tenantId,
      shipmentId: ctx.shipmentId,
      awb: ctx.awb,
      caseId: ctx.caseId,
      actionType: p.actionType,
      payload: p.payload,
      createdBy: "agent",
      ...(ctx.requestedAt === undefined ? {} : { requestedAt: ctx.requestedAt }),
    });
    const t: TurnTrace = { intent: "confirm_yes", category: p.category, execution: r, llm: "not_called" };
    state.pending = null;
    if (r.outcome === "verified") {
      state.status = "verified_closed";
      const msg =
        p.actionType === "reattempt"
          ? T.doneReattempt(lang, String(p.payload.date), p.payload.slot as Slot)
          : p.actionType === "address_update"
            ? T.doneAddress(lang)
            : p.actionType === "payment_mode"
              ? T.donePrepaid(lang, r.paymentLink ?? null)
              : T.doneRto(lang);
      return { state, messages: [msg], trace: t };
    }
    state.status = "escalated";
    if (r.outcome === "needs_human_review" || r.outcome === "deferred") return { state, messages: [T.notVerified(lang)], trace: t };
    return { state, messages: [T.handoff(lang)], trace: t };
  }

  private async optOut(ctx: EngineContext, state: EngineState, intent: Intent): Promise<TurnResult> {
    const scope = resolveOptOutScope({ tenantKind: ctx.tenantKind, evalApiEnabled: ctx.evalApiEnabled });
    // Local suppression first: it takes effect immediately for chat, reminders and voice.
    await this.deps.suppression.record({
      tenantId: ctx.tenantId,
      brandId: ctx.brandId,
      scope,
      contactHmac: ctx.contactHmac,
      shipmentId: ctx.shipmentId,
      source: intent === "opt_out_command" ? "stop_command" : "natural_language",
    });
    state.status = "opted_out";
    state.category = "opt_out";
    state.pending = null;
    state.awaitingField = null;
    const r = await this.deps.executor.execute({
      tenantId: ctx.tenantId,
      shipmentId: ctx.shipmentId,
      awb: ctx.awb,
      caseId: ctx.caseId,
      actionType: "opt_out",
      payload: {},
      createdBy: "agent",
    });
    // Confirm exactly once, whatever the TMS outcome: local suppression already holds.
    return { state, messages: [T.optOutConfirmed(state.language)], trace: { intent, category: "opt_out", execution: r, llm: "not_called" } };
  }
}

function acknowledged(lang: Language, p: ContactPreference): string {
  switch (p.kind) {
    case "no_call":
      return T.noCallNoted(lang, p.until);
    case "hold":
      return T.holdNoted(lang, p.until);
    case "no_channel":
      return T.noChannelNoted(lang, p.code);
    case "frequency":
      return T.frequencyNoted(lang, p.code);
  }
}

function readbackText(lang: Language, p: PendingAction): string {
  const v = p.payload as Record<string, string>;
  switch (p.actionType) {
    case "reattempt":
      return T.readbackReattempt(lang, v.date!, v.slot as Slot);
    case "address_update":
      return T.readbackAddress(lang, { line1: v.line1!, landmark: v.landmark!, city: v.city!, pincode: v.pincode! });
    case "payment_mode":
      return T.readbackPrepaid(lang);
    default:
      return T.readbackRto(lang);
  }
}

function trace(intent: Intent | null, category: OutcomeCategory): TurnTrace {
  return { intent, category, execution: null, llm: "not_called" };
}
