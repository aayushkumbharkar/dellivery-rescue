/**
 * D1 suppression store (customer_opt_outs), decision D-2:
 *  - production tenants: scope 'contact' = tenant + brand + HMAC(normalized phone);
 *  - evaluator tenants with EVAL_API_ENABLED=true: scope 'shipment' (the scope is
 *    resolved by the caller with resolveOptOutScope; D1 refuses a shipment-scoped
 *    row for a production tenant via trigger).
 * Recording is idempotent (unique indexes). A lookup checks both scopes, so a
 * contact-level opt-out also silences an evaluator shipment of that contact.
 * Checked at the moment of use: opener, every turn, and reminder fire time.
 */
import { sha256Hex } from "../../domain/ledger/idempotency";
import type { SuppressionLookup, SuppressionRecord, SuppressionStore } from "../../domain/optout/scope";
import type { Clock } from "../../domain/time/ist";

export type OptOutSource = "stop_command" | "natural_language" | "operator" | "tms";

export class D1SuppressionStore implements SuppressionStore {
  constructor(
    private readonly db: D1Database,
    private readonly clock: Clock,
  ) {}

  async record(r: SuppressionRecord & { source?: OptOutSource }): Promise<void> {
    const key = r.scope === "contact" ? `${r.tenantId}|${r.brandId}|contact|${r.contactHmac}` : `${r.tenantId}|shipment|${r.shipmentId}`;
    const id = `opt_${(await sha256Hex(key)).slice(0, 32)}`;
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO customer_opt_outs (id, tenant_id, brand_id, scope, contact_hmac, shipment_id, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(id, r.tenantId, r.brandId, r.scope, r.contactHmac || null, r.scope === "shipment" ? r.shipmentId : null, r.source ?? "stop_command", this.clock.now())
      .run();
  }

  async isSuppressed(q: SuppressionLookup): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT 1 AS hit FROM customer_opt_outs
         WHERE tenant_id = ?1 AND ((scope = 'contact' AND brand_id = ?2 AND contact_hmac = ?3) OR (scope = 'shipment' AND shipment_id = ?4))
         LIMIT 1`,
      )
      .bind(q.tenantId, q.brandId, q.contactHmac || "-", q.shipmentId)
      .first<{ hit: number }>();
    return row !== null;
  }
}
