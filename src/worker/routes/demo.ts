/**
 * Public demo: creates ONE synthetic failed delivery in the isolated demo tenant and returns a signed link to
 * its chat. The routes exist only when DEMO_ENABLED === "true". Nothing here reads or writes another tenant,
 * and the demo tenant's only credential opens the simulated TMS (demo/demo-tms.ts).
 */
import { Hono } from "hono";
import { z } from "zod";
import { systemClock } from "../../domain/time/ist";
import { LanguageSchema } from "../../shared/contracts/domain";
import { ReasonCodeSchema, type ReasonCode, type TmsNdrEvent } from "../../shared/contracts/tms";
import { chatLinkPath, createChatLink } from "../chat/link";
import { DEMO_TENANT_ID, DEMO_TMS_KEY } from "../config/tenants";
import { startConversation, type ServiceDeps } from "../conversations/service";
import { demoShipment } from "../demo/demo-tms";
import { configProblems, type AppEnv } from "../env";
import { NdrIngestor } from "../ingest/ndr-ingestor";
import { credentialStore, ensureTenant } from "../tms/client-factory";

const LINK_TTL_MS = 24 * 60 * 60_000;
/** Anyone may call this, so the number of cases it can create is bounded. */
export const DEMO_CASES_PER_HOUR = 120;

const RequestSchema = z.object({
  reason: ReasonCodeSchema,
  language: LanguageSchema,
  /** false: only the failed delivery, as the courier reports it; an operator starts its chat. */
  startChat: z.boolean().default(true),
});

const REMARKS: Record<ReasonCode, string> = {
  CUSTOMER_NOT_REACHABLE: "Phone not answered, door locked",
  ADDRESS_ISSUE: "House number not found",
  FUTURE_DELIVERY_REQUESTED: "Customer asked for another day",
  CUSTOMER_REFUSED: "Customer did not accept the parcel",
  COD_NOT_READY: "Cash was not ready",
};
const BRANDS = ["Demo Threads", "Demo Kitchen", "Demo Books"];
const PEOPLE = ["Asha Sample", "Ravi Sample", "Meena Sample", "Karthik Sample", "Farah Sample", "Dev Sample"];
const PLACES: [line1: string, city: string, pincode: string][] = [
  ["12 Sample Street", "Bengaluru", "560001"],
  ["7 Example Marg", "New Delhi", "110001"],
  ["34 Placeholder Road", "Chennai", "600001"],
  ["9 Specimen Lane", "Mumbai", "400001"],
];

/** Every value is invented. The number is never dialled or messaged: the product has no SMS, WhatsApp or voice. */
function syntheticNdr(serial: number, reason: ReasonCode, language: string, now: number): TmsNdrEvent {
  const id = String(serial).padStart(8, "0");
  const [line1, city, pincode] = PLACES[serial % PLACES.length]!;
  const cod = reason === "COD_NOT_READY" || serial % 2 === 0;
  return {
    ndr_id: `ndr_demo_${id}`,
    awb: `DEMO${id}`,
    brand: BRANDS[serial % BRANDS.length]!,
    reason_code: reason,
    courier_remark: REMARKS[reason],
    attempt_no: 1,
    attempted_at: new Date(now - (2 + (serial % 5)) * 60 * 60_000).toISOString(),
    payment_mode: cod ? "COD" : "PREPAID",
    cod_amount: cod ? 399 + (serial % 9) * 100 : 0,
    customer: { name: PEOPLE[serial % PEOPLE.length]!, phone: `+9190000${id.slice(-5)}`, preferred_language: language },
    address: { line1, city, pincode },
    items: [{ sku: "DEMO-1", name: "Demo item", qty: 1 }],
  };
}

const error = (code: string, message: string) => ({ error: { code, message } });

export function demoRoutes(overrides: Partial<ServiceDeps> = {}) {
  const r = new Hono<{ Bindings: AppEnv }>();
  const deps: ServiceDeps = { clock: systemClock, ...overrides };

  r.post("/chats", async (c) => {
    c.header("Cache-Control", "no-store");
    const env = c.env;
    if (env.DEMO_ENABLED !== "true" || !env.DEMO_TMS) return c.json(error("NOT_FOUND", "Not found"), 404);
    if (configProblems(env).length > 0) return c.json(error("CONFIG_INVALID", "The demo is not available right now"), 503);
    const parsed = RequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(error("BAD_REQUEST", "Choose a reason and a language"), 400);
    const { reason, language, startChat } = parsed.data;
    const now = deps.clock.now();

    await ensureTenant(env.DB, DEMO_TENANT_ID, "evaluator", "Demo (synthetic)", now, "DEMO_TENANT_ID");
    const recent = await env.DB.prepare("SELECT COUNT(*) AS n FROM ndr_cases WHERE tenant_id = ? AND created_at > ?").bind(DEMO_TENANT_ID, now - 60 * 60_000).first<{ n: number }>();
    if ((recent?.n ?? 0) >= DEMO_CASES_PER_HOUR) return c.json(error("DEMO_BUSY", "Many demo chats were started in the last hour. Try again later."), 429);
    await credentialStore(env).put(DEMO_TENANT_ID, DEMO_TMS_KEY, now);

    const ndr = syntheticNdr(crypto.getRandomValues(new Uint32Array(1))[0]! % 100_000_000, reason, language, now);
    await demoShipment(env.DEMO_TMS, ndr.awb).seed(ndr);
    if (!startChat) {
      await new NdrIngestor(env.DB, { dataKeyB64: env.DATA_ENCRYPTION_KEY!, identityHmacKeyB64: env.IDENTITY_HMAC_KEY! }).ingest(DEMO_TENANT_ID, [ndr], "poll", "open", now);
      return c.json({ awb: ndr.awb }, 201);
    }
    const res = await startConversation(env, deps, { tenantId: DEMO_TENANT_ID, tenantKind: "evaluator", apiKey: DEMO_TMS_KEY, awb: ndr.awb, channel: "chat" });
    if (res.kind === "error") return c.json(error(res.code, "The demo chat could not be started. Try again."), 503);
    const token = await createChatLink(env.CHAT_LINK_SECRET!, { tenantId: DEMO_TENANT_ID, conversationId: res.conversationId }, now + LINK_TTL_MS);
    return c.json({ awb: ndr.awb, path: chatLinkPath(token) }, 201);
  });

  return r;
}
