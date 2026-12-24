/** Shared rig for the Stage 3 evaluator API workers tests: fake clock, fetch-level fake TMS, spy provider, captured logs. */
import { env } from "cloudflare:workers";
import { MockProvider } from "../../../src/ai/mock-provider";
import type { LlmProvider, LlmRequest } from "../../../src/ai/provider";
import { FakeClock } from "../../../src/domain/time/ist";
import type { TmsNdrEvent } from "../../../src/shared/contracts/tms";
import type { ServiceDeps } from "../../../src/worker/conversations/service";
import type { AppEnv } from "../../../src/worker/env";
import { createApp } from "../../../src/worker/index";
import { FakeTmsApi } from "../../support/fake-tms-api";
import { syntheticNdr } from "../../support/fake-tms-http";

export const WED_10_IST = Date.parse("2026-12-23T10:00:00+05:30");
export let counter = 2_000_000 + Math.floor(Math.random() * 40_000_000);

export class SpyProvider implements LlmProvider {
  readonly name = "spy";
  readonly model = "spy";
  readonly requests: LlmRequest[] = [];
  private readonly inner = new MockProvider();
  propose(req: LlmRequest) {
    this.requests.push(structuredClone(req));
    return this.inner.propose(req);
  }
}

export const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export function rig(o: { tenant?: string; start?: number } = {}) {
  const clock = new FakeClock(o.start ?? WED_10_IST);
  const api = new FakeTmsApi(clock);
  const spy = new SpyProvider();
  const logs: string[] = [];
  const deps: ServiceDeps = { clock, fetch: api.fetch, sleep: async () => undefined, provider: spy, logSink: (l) => logs.push(l), armTimers: false, lockWaitMs: 10_000 };
  const app = createApp(deps);
  const tenant = o.tenant ?? "tnt_eval_suite";
  const e = { ...env, EVAL_API_ENABLED: "true", EVAL_TENANT_ID: tenant, TMS_BASE_URL: "https://tms.fake.invalid" } as AppEnv;
  const key = `sk_test_FAKE_${crypto.randomUUID()}`;
  const ndr = (over: Partial<TmsNdrEvent> = {}) => syntheticNdr(++counter, { customer: { name: "Synthetic Person", phone: `+9198${String(counter).slice(-8).padStart(8, "0")}`, preferred_language: "en" }, ...over });
  const start = async (awb: string, k = key) => {
    const r = await app.request("/api/eval/conversations", post({ awb, tms_api_key: k }), e);
    return { status: r.status, body: (await r.json()) as { conversation_id: string; messages: { text: string }[]; error?: { code: string } } };
  };
  const say = async (id: string, text: string) => {
    const r = await app.request(`/api/eval/conversations/${id}/messages`, post({ text }), e);
    return { status: r.status, body: (await r.json()) as { messages: { text: string }[]; error?: { code: string } } };
  };
  return { clock, api, spy, logs, deps, app, e, tenant, key, ndr, start, say };
}


/** A fresh unique counter value (AWB / ndr id / phone suffix). */
export function nextCounter(): number {
  return ++counter;
}
