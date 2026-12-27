/**
 * Opt-out scope (decision D-2).
 *
 * Production: suppression applies to the CUSTOMER within the tenant+brand,
 * identified by HMAC-SHA256(IDENTITY_HMAC_KEY, normalized phone). Plaintext
 * phones are never lookup keys.
 *
 * A production customer with no phone on record cannot be identified: the opt-out is then kept for
 * the shipment (worker/db/consent-target.ts) and never presented as covering the customer.
 *
 * Evaluator mode: per-shipment scope, ONLY for evaluator tenants AND only when
 * EVAL_API_ENABLED=true — sandbox-created NDRs all reuse one seed phone, so a
 * contact-scoped STOP would silence unrelated evaluator shipments. This exception
 * is never applied to production tenants.
 */
import type { TenantKind } from "../../shared/contracts/domain";
import { hmacSha256Hex } from "../privacy/crypto";

export type OptOutScope = "contact" | "shipment";

/** Normalize an Indian mobile number to 10 digits, or null if not a valid mobile. */
export function normalizePhone(raw: string): string | null {
  let d = raw.replace(/\D/g, "");
  if (d.length === 13 && d.startsWith("091")) d = d.slice(3);
  else if (d.length === 12 && d.startsWith("91")) d = d.slice(2);
  else if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  return /^[6-9]\d{9}$/.test(d) ? d : null;
}

export async function contactIdentityHmac(
  hmacKeyB64: string,
  tenantId: string,
  brandId: string,
  phone: string,
): Promise<string> {
  const normalized = normalizePhone(phone);
  if (!normalized) throw new Error("contactIdentityHmac: invalid phone");
  return hmacSha256Hex(hmacKeyB64, `contact:v1|${tenantId}|${brandId}|${normalized}`);
}

export function resolveOptOutScope(p: { tenantKind: TenantKind; evalApiEnabled: boolean }): OptOutScope {
  return p.tenantKind === "evaluator" && p.evalApiEnabled ? "shipment" : "contact";
}

export interface SuppressionRecord {
  tenantId: string;
  brandId: string;
  scope: OptOutScope;
  contactHmac: string;
  shipmentId: string;
  /** How the opt-out was expressed (stored by the D1 store; ignored in memory). */
  source?: "stop_command" | "natural_language" | "operator" | "tms";
}

export interface SuppressionLookup {
  tenantId: string;
  brandId: string;
  contactHmac: string;
  shipmentId: string;
}

/**
 * Stage 3: async so the D1 store (worker/db/d1-suppression-store.ts) is checked
 * directly, at the moment of use (opener, every turn, reminder fire time).
 */
export interface SuppressionStore {
  record(r: SuppressionRecord): unknown;
  isSuppressed(q: SuppressionLookup): boolean | Promise<boolean>;
}

/** Mirrors the D1 customer_opt_outs uniqueness rules; used by tests and the eval harness. */
export class InMemorySuppressionStore implements SuppressionStore {
  private readonly contact = new Set<string>();
  private readonly shipment = new Set<string>();
  record(r: SuppressionRecord): void {
    if (r.scope === "contact") this.contact.add(`${r.tenantId}|${r.brandId}|${r.contactHmac}`);
    else this.shipment.add(`${r.tenantId}|${r.shipmentId}`);
  }
  isSuppressed(q: SuppressionLookup): boolean {
    return this.contact.has(`${q.tenantId}|${q.brandId}|${q.contactHmac}`) || this.shipment.has(`${q.tenantId}|${q.shipmentId}`);
  }
  count(): number {
    return this.contact.size + this.shipment.size;
  }
}
