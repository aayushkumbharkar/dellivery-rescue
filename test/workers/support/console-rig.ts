/** Ops console test rig on top of the Stage 3 evaluator rig: provisions synthetic operators and keeps their session cookie. */
import { env } from "cloudflare:workers";
import { provisionOperator, type OperatorRole } from "../../../src/worker/console/auth";
import { ensureTenant } from "../../../src/worker/tms/client-factory";
import { post, rig, WED_10_IST } from "./eval-rig";

export async function consoleRig(o: { tenant?: string; role?: OperatorRole; kind?: "production" | "evaluator" } = {}) {
  const r = rig({ tenant: o.tenant ?? `tnt_ops_${crypto.randomUUID().slice(0, 12)}` });
  await ensureTenant(env.DB, r.tenant, o.kind ?? "evaluator", "Evaluator", WED_10_IST, "EVAL_TENANT_ID");
  const login = async (role: OperatorRole) => {
    const op = await provisionOperator(env.DB, r.e.IDENTITY_HMAC_KEY!, { tenantId: r.tenant, email: `${crypto.randomUUID()}@ops.test`, displayName: "Synthetic Operator", role, now: WED_10_IST });
    const res = await r.app.request("/api/console/login", post({ accessKey: op.accessKey }), r.e);
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0]!;
    const call = async <T = any>(method: string, path: string, body?: unknown) => {
      const x = await r.app.request(`/api/console${path}`, { method, headers: { cookie, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, r.e);
      return { status: x.status, body: (await x.json()) as T };
    };
    return { ...op, cookie, call, status: res.status, setCookie: res.headers.get("set-cookie") };
  };
  const operator = await login(o.role ?? "ops_agent");
  /** Starts an eligible evaluator conversation and returns its ids. */
  const opened = async (over: Parameters<typeof r.ndr>[0] = {}) => {
    const n = r.api.addNdr(r.ndr(over));
    const s = await r.start(n.awb);
    const id = s.body.conversation_id;
    const row = (await env.DB.prepare("SELECT case_id, shipment_id FROM conversations WHERE tenant_id = ? AND id = ?").bind(r.tenant, id).first<{ case_id: string; shipment_id: string }>())!;
    return { n, id, caseId: row.case_id, shipmentId: row.shipment_id };
  };
  const conv = (id: string) =>
    env.DB.prepare("SELECT state, takeover_operator_id, reminder_status, reminder_count, eligibility_code FROM conversations WHERE tenant_id = ? AND id = ?").bind(r.tenant, id).first<Record<string, unknown>>();
  const messages = async (id: string) =>
    (await env.DB.prepare("SELECT sender, direction FROM messages WHERE tenant_id = ? AND conversation_id = ? ORDER BY seq").bind(r.tenant, id).all<{ sender: string; direction: string }>()).results;
  return { ...r, login, operator, opened, conv, messages };
}
