/** Demo guests against the real Worker routes, D1, Durable Objects and simulated TMS. The clock can be moved. */
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { demoShipment } from "../../../src/worker/demo/demo-tms";
import type { LimitRule } from "../../../src/worker/durable/guest-limiter";
import type { AppEnv } from "../../../src/worker/env";
import { createApp } from "../../../src/worker/index";

export const e = { ...(env as unknown as AppEnv), DEMO_ENABLED: "true" };
export const time = { offset: 0 };
export const clock = { now: () => Date.now() + time.offset };
export const logs: string[] = [];
export const app = createApp({ armTimers: false, clock, logSink: (l) => logs.push(l) });

let ipSerial = 0;
export const newIp = () => `198.51.${Math.floor(++ipSerial / 250)}.${(ipSerial % 250) + 1}`;
export const enter = (o: { ip?: string; body?: unknown; headers?: Record<string, string>; cookie?: string; e?: AppEnv } = {}) =>
  app.request(
    "/api/console/guest",
    { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": o.ip ?? newIp(), ...(o.cookie ? { cookie: o.cookie } : {}), ...o.headers }, body: JSON.stringify(o.body ?? {}) },
    o.e ?? e,
  );
export const cookieOf = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0]!;
export const caller = (cookie: string) => async (method: string, path: string, body?: unknown, on: AppEnv = e, headers: Record<string, string> = {}) => {
  const res = await app.request(`/api/console${path}`, { method, headers: { cookie, "content-type": "application/json", ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }) }, on);
  return { status: res.status, retryAfter: res.headers.get("retry-after"), body: (await res.json()) as any };
};
export async function guest(ip?: string) {
  const res = await enter(ip ? { ip } : {});
  expect(res.status).toBe(200);
  const body = (await res.json()) as { operator: { id: string } };
  const cookie = cookieOf(res);
  return { id: body.operator.id, cookie, call: caller(cookie) };
}
export async function demoCase(reason = "CUSTOMER_NOT_REACHABLE") {
  const res = await app.request("/api/demo/chats", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason, language: "en" }) }, e);
  expect(res.status).toBe(201);
  const { awb } = (await res.json()) as { awb: string };
  return (await env.DB.prepare("SELECT v.id, v.case_id AS caseId, s.awb FROM conversations v JOIN shipments s ON s.id = v.shipment_id WHERE s.awb = ?").bind(awb).first<{ id: string; caseId: string; awb: string }>())!;
}
export const conv = (id: string) => env.DB.prepare("SELECT state, takeover_operator_id AS holder FROM conversations WHERE id = ?").bind(id).first<{ state: string; holder: string | null }>();
/** A day the TMS accepts: tomorrow, or Monday when tomorrow is a Sunday. */
const bookable = () => {
  const day = (n: number) => new Date(Date.now() + 19_800_000 + n * 86_400_000);
  return day(day(1).getUTCDay() === 0 ? 2 : 1).toISOString().slice(0, 10);
};
export const book = () => ({ requestId: crypto.randomUUID(), action: { type: "reattempt", date: bookable(), slot: "evening" } });
export const message = (text: string) => ({ requestId: crypto.randomUUID(), text });

/** What the simulated TMS itself recorded for a shipment. */
export const tmsEvents = async (awb: string) =>
  ((await (await demoShipment(e.DEMO_TMS!, awb).fetch(new Request(`https://demo-tms.invalid/v1/shipments/${awb}`))).json()) as { timeline: { event: string }[] }).timeline.map((t) => t.event);

const limiter = (name: string) => e.GUEST_LIMITER!.get(e.GUEST_LIMITER!.idFromName(name));
/** Places taken in one real counter. */
export const used = (name: string) => runInDurableObject(limiter(name), async (_o, s) => (await s.storage.get<{ places: unknown[] }>("places"))?.places.length ?? 0);
export const overwrite = (name: string, value: unknown) => runInDurableObject(limiter(name), (_o, s) => s.storage.put("places", value));
export const clear = (name: string) => runInDurableObject(limiter(name), (_o, s) => s.storage.deleteAll());
/** Fills a counter to its limit as of `at`, without thousands of calls. */
export const fill = (name: string, { limit, windowMs }: LimitRule, at = clock.now()) =>
  overwrite(name, { keepMs: windowMs, places: Array.from({ length: limit }, (_, i) => [at, `seed-${i}`]) });
