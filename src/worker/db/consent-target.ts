/**
 * Who a STOP or a contact preference covers (D-2). Evaluator tenants: one shipment. Production: the
 * contact of this brand, or the shipment alone when no phone is on record.
 */
import { resolveOptOutScope, type SuppressionRecord } from "../../domain/optout/scope";
import type { TenantKind } from "../../shared/contracts/domain";
import { evalApiEnabled, type AppEnv } from "../env";

export type ConsentTarget = Omit<SuppressionRecord, "source">;

/** The contacts of a `conversations` row: its own, or the phone on record for its shipment. */
export const isContactOfConversation = (column: string) => `(${column} = conversations.contact_hmac OR ${column} IN (
      SELECT ci.identifier_hmac FROM shipments cs JOIN customer_identifiers ci ON ci.tenant_id = cs.tenant_id AND ci.customer_id = cs.customer_id AND ci.kind = 'phone'
      WHERE cs.tenant_id = conversations.tenant_id AND cs.id = conversations.shipment_id))`;

/** Null only when the shipment itself is unknown. `contactHmac`: the conversation's contact, if it has one. */
export async function consentTarget(env: AppEnv, tenantId: string, shipmentId: string, contactHmac: string | null): Promise<ConsentTarget | null> {
  const row = await env.DB.prepare(
    `SELECT t.kind AS kind, s.brand_id AS brand_id,
       (SELECT ci.identifier_hmac FROM customer_identifiers ci WHERE ci.tenant_id = s.tenant_id AND ci.customer_id = s.customer_id AND ci.kind = 'phone' LIMIT 1) AS phone
     FROM shipments s JOIN tenants t ON t.id = s.tenant_id WHERE s.tenant_id = ? AND s.id = ?`,
  )
    .bind(tenantId, shipmentId)
    .first<{ kind: TenantKind; brand_id: string; phone: string | null }>();
  if (!row) return null;
  const contact = contactHmac ?? row.phone ?? "";
  const scope = contact ? resolveOptOutScope({ tenantKind: row.kind, evalApiEnabled: evalApiEnabled(env) }) : "shipment";
  return { tenantId, brandId: row.brand_id, scope, contactHmac: contact, shipmentId };
}
