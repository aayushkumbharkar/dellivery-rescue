/**
 * Contact preferences (contact_preferences, owner policy 2). Scoped like an opt-out: production by
 * tenant + brand + HMAC of the phone (by shipment when there is none), evaluator tenants by shipment. The newest wish of a kind (for no_channel: of a channel) wins.
 *
 * What each one does: hold: nothing is sent first (opener, reminder, operator). frequency: no reminders; the
 * opener is the only message sent first. no_call, no_channel: shown to the operator. The web chat is
 * neither a call nor one of those channels, so they never block it.
 */
import type { Channel, ContactPreference, Frequency } from "../../domain/policy/contact-preference";
import { sha256Hex } from "../../domain/ledger/idempotency";
import type { SuppressionLookup, SuppressionRecord } from "../../domain/optout/scope";
import { isContactOfConversation } from "./consent-target";

const MATCH = "p.tenant_id = ?1 AND ((p.scope = 'contact' AND p.brand_id = ?2 AND p.contact_hmac = ?3) OR (p.scope = 'shipment' AND p.shipment_id = ?4))";

/**
 * A hold that still stops this conversation from being written to first. Binds: now. Only its time (one with no known
 * end has none) or an explicit change (`lift`, a newer hold) ends it; an ordinary message from the customer does not.
 */
export const HELD_SQL = `EXISTS (SELECT 1 FROM contact_preferences p WHERE p.tenant_id = conversations.tenant_id AND p.kind = 'hold' AND (p.until_at IS NULL OR p.until_at > ?)
  AND ((p.scope = 'contact' AND p.brand_id = conversations.brand_id AND ${isContactOfConversation("p.contact_hmac")})
    OR (p.scope = 'shipment' AND p.shipment_id = conversations.shipment_id)))`;

export interface CurrentPreferences {
  noCalls: boolean;
  noCallsUntil: number | null;
  held: boolean;
  /** Null while `held`: the customer has not said until when. */
  holdUntil: number | null;
  noChannels: Channel[];
  frequency: Frequency | null;
}

export class D1ContactPreferences {
  constructor(private readonly db: D1Database) {}

  async record(r: Omit<SuppressionRecord, "source">, p: ContactPreference, now: number): Promise<void> {
    const who = r.scope === "contact" ? `${r.brandId}|contact|${r.contactHmac}` : `shipment|${r.shipmentId}`;
    const id = `cpf_${(await sha256Hex(`${r.tenantId}|${who}|${p.kind}${p.kind === "no_channel" ? `|${p.code}` : ""}`)).slice(0, 32)}`;
    await this.db
      .prepare(
        `INSERT INTO contact_preferences (id, tenant_id, brand_id, scope, contact_hmac, shipment_id, kind, code, until_at, set_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET code = excluded.code, until_at = excluded.until_at, set_at = excluded.set_at WHERE excluded.set_at >= contact_preferences.set_at`,
      )
      .bind(id, r.tenantId, r.brandId, r.scope, r.contactHmac || null, r.scope === "shipment" ? r.shipmentId : null, p.kind, "code" in p ? p.code : "", p.until, now)
      .run();
  }

  /** The customer took these wishes back ("you can message me now" ends a frequency too). They end now; the rows stay. */
  async lift(q: SuppressionLookup, lifted: ReadonlyArray<ContactPreference["kind"]>, now: number): Promise<void> {
    const kinds = lifted.includes("hold") ? [...lifted, "frequency"] : lifted;
    await this.db
      .prepare(`UPDATE contact_preferences AS p SET until_at = ?5, set_at = ?5 WHERE ${MATCH} AND p.kind IN (${kinds.map((k) => `'${k}'`).join(", ")}) AND p.code IN ('', 'whatsapp', 'unclear', 'daily', 'weekly', 'important_only') AND (p.until_at IS NULL OR p.until_at > ?5) AND p.set_at <= ?5`)
      .bind(q.tenantId, q.brandId, q.contactHmac || "-", q.shipmentId, now)
      .run();
  }

  /** What stands now for this contact or shipment. */
  async current(q: SuppressionLookup, now: number): Promise<CurrentPreferences> {
    return readPreferences((await this.currentStmt(q, now).all<PreferenceRow>()).results);
  }
  currentStmt(q: SuppressionLookup, now: number): D1PreparedStatement {
    return this.db
      .prepare(`SELECT p.kind AS kind, p.code AS code, p.until_at AS until_at FROM contact_preferences p WHERE ${MATCH} AND (p.until_at IS NULL OR p.until_at > ?5) ORDER BY p.set_at`)
      .bind(q.tenantId, q.brandId, q.contactHmac || "-", q.shipmentId, now);
  }
}

export interface PreferenceRow {
  kind: ContactPreference["kind"];
  code: string;
  until_at: number | null;
}
export function readPreferences(results: PreferenceRow[]): CurrentPreferences {
  const of = (kind: ContactPreference["kind"]) => results.filter((x) => x.kind === kind);
  /** The last to end; null when one of them has no end. */
  const end = (rows: typeof results) => (rows.length === 0 || rows.some((x) => x.until_at === null) ? null : Math.max(...rows.map((x) => x.until_at!)));
  const [calls, holds] = [of("no_call"), of("hold")];
  return {
    noCalls: calls.length > 0,
    noCallsUntil: end(calls),
    held: holds.length > 0,
    holdUntil: end(holds),
    noChannels: [...new Set(of("no_channel").map((x) => x.code as Channel))],
    frequency: (of("frequency").at(-1)?.code as Frequency | undefined) ?? null,
  };
}
