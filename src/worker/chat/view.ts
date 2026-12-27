/** The customer-safe view of one conversation. Tenant-scoped; decrypts only its message bodies. */
import type { ChatPhase, ChatView } from "../../shared/contracts/chat";
import { ADDRESS_FIELDS, type AddressField } from "../../shared/contracts/chat";
import { DEMO_TENANT_ID } from "../config/tenants";
import { loadActiveBrandConfig } from "../db/brand-config-repo";
import { ConversationRepository, type ConversationRow } from "../db/conversation-repo";
import type { AppEnv } from "../env";

const PHASE: Record<ConversationRow["state"], ChatPhase> = {
  opened: "open",
  awaiting_reply: "open",
  collecting_fields: "collecting",
  awaiting_confirmation: "confirm",
  executing: "pending",
  verified_closed: "done",
  escalated: "team_follow_up",
  needs_ops_review: "team_follow_up",
  human_takeover: "with_team",
  closed_polite: "closed",
  ineligible: "closed",
  opted_out: "stopped",
};

const ADDRESS_STATES: ReadonlySet<ConversationRow["state"]> = new Set(["opened", "awaiting_reply", "collecting_fields", "awaiting_confirmation"]);

/** The form fields still needed: the engine asks in order line1, landmark, pincode. */
export function addressFieldsFor(row: Pick<ConversationRow, "state" | "awaiting_field">): AddressField[] {
  if (!ADDRESS_STATES.has(row.state)) return [];
  const from = row.state === "collecting_fields" && row.awaiting_field ? ADDRESS_FIELDS.indexOf(row.awaiting_field) : 0;
  return ADDRESS_FIELDS.slice(from);
}

export async function chatView(env: AppEnv, repo: ConversationRepository, row: ConversationRow): Promise<ChatView> {
  const brand = await env.DB.prepare("SELECT name FROM brands WHERE tenant_id = ? AND id = ?").bind(row.tenant_id, row.brand_id).first<{ name: string }>();
  // STOP on an already finished conversation keeps its final state; the timeline records the opt-out.
  const optedOut = await env.DB.prepare("SELECT 1 AS hit FROM shipment_timeline WHERE tenant_id = ? AND conversation_id = ? AND event_type = 'opt_out_recorded' LIMIT 1")
    .bind(row.tenant_id, row.id)
    .first();
  const phase = optedOut ? "stopped" : PHASE[row.state];
  const enabled = row.brand_id ? (await loadActiveBrandConfig(env.DB, row.tenant_id, row.brand_id)).enabledActions.address_update : false;
  const addressFields = !optedOut && enabled ? addressFieldsFor(row) : [];
  const messages = await repo.listMessages(row.tenant_id, row.id);
  const expected =
    addressFields.length > 0 &&
    ((row.state === "collecting_fields" && row.awaiting_field !== null) || (row.state === "awaiting_reply" && row.reason_code === "ADDRESS_ISSUE" && row.last_inbound_at === null));
  return {
    ...(row.tenant_id === DEMO_TENANT_ID ? { demo: true as const } : {}),
    brand: brand?.name ?? "",
    language: row.language,
    phase,
    addressFields,
    addressExpected: expected,
    readback: phase === "confirm" ? row.version : null,
    messages: messages
      .filter((m) => m.sender !== "system")
      .map((m) => ({ id: m.id, from: m.sender === "operator" ? "team" : m.sender === "customer" ? "customer" : "agent", text: m.text, language: m.language, at: m.createdAt })),
  };
}
