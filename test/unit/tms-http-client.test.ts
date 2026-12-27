/**
 * HttpTmsClient against a scripted fake fetch (no network). Synthetic data only.
 * Covers: auth, paths/query/payloads, URL encoding, normalization, fail-closed
 * parsing, sanitized diagnostics/logs, timeouts, network errors, 5xx backoff,
 * 429 + Retry-After, no 4xx retry, write classification, webhook URL refusal,
 * and the shared 20/min budget across client instances.
 */
import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/domain/logging/logger";
import { HttpTmsClient, parseRetryAfter, webhookUrlProblem, type HttpTmsClientOptions } from "../../src/tms/http-client";
import { InMemoryRateGate, stage2LimiterConfig, type RateGate } from "../../src/tms/rate-gate";
import { VirtualClock, maxInWindow } from "../support/virtual-clock";

const BASE = "https://tms.fake.invalid";
const KEY = "sk_test_FAKE_KEY_9f8e7d6c5b4a";

type Handler = (req: { url: URL; method: string; headers: Headers; body: unknown }) => Response | Promise<Response>;

interface Call {
  t: number;
  url: URL;
  method: string;
  headers: Headers;
  body: unknown;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}
const err = (status: number, code: string, headers: Record<string, string> = {}) => json(status, { error: { code, message: `synthetic ${code} for DLVS0000001 +919999999999` } }, headers);

const SHIPMENT = {
  awb: "DLVS0000001",
  brand: "SynthBrand",
  status: "NDR",
  payment_mode: "COD",
  cod_amount: 499,
  address: { line1: "1 Synthetic Lane", city: "Testpur", pincode: "560001" },
  next_attempt: null,
  opted_out: false,
  timeline: [{ at: "2026-12-24T05:00:00Z", event: "DELIVERY_FAILED", detail: "x" }],
  internal_only: "stripped",
};
const NDR = {
  ndr_id: "ndr_s1",
  awb: "DLVS0000001",
  brand: "SynthBrand",
  reason_code: "CUSTOMER_NOT_REACHABLE",
  courier_remark: "synthetic",
  attempt_no: 1,
  attempted_at: "2026-12-24T05:00:00Z",
  payment_mode: "COD",
  cod_amount: 499,
  customer: { name: "Test Person", phone: "+919999999999", preferred_language: "en" },
  address: { line1: "1 Synthetic Lane", city: "Testpur", pincode: "560001" },
  items: [{ sku: "S1", name: "Thing", qty: 1 }],
};
const WRITE_RESP = {
  awb: "DLVS0000001",
  status: "REATTEMPT_SCHEDULED",
  next_attempt: { date: "2026-12-26", slot: "morning" },
  address: { line1: "1 Synthetic Lane", city: "Testpur", pincode: "560001" },
  payment_mode: "COD",
  payment_link: null,
  opted_out: false,
};
const page = (data: unknown[], p: number, next: number | null, total = 2000) => ({ data, page: p, per_page: 50, total, next_page: next });

/** An unbounded gate so single-client tests are not rate-limited. */
function openGate(): RateGate & { pauses: number[]; acquires: string[] } {
  const g = {
    pauses: [] as number[],
    acquires: [] as string[],
    acquire: async (p: string) => {
      g.acquires.push(p);
      return { waitMs: 0 };
    },
    pause: async (s: number) => {
      g.pauses.push(s);
    },
  };
  return g;
}

function setup(handler: Handler | Handler[], over: Partial<HttpTmsClientOptions> = {}) {
  const calls: Call[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const queue = Array.isArray(handler) ? [...handler] : null;
  const clock = { t: 0 };
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const method = init?.method ?? "GET";
    calls.push({ t: clock.t, url, method, headers, body });
    const h = queue ? queue.shift() : (handler as Handler);
    if (!h) throw new Error("fake fetch: no scripted response left");
    if (init?.signal?.aborted) throw new DOMException("aborted", "AbortError");
    return h({ url, method, headers, body });
  }) as typeof fetch;
  const gate = over.gate ?? openGate();
  const client = new HttpTmsClient({
    baseUrl: `${BASE}/`,
    apiKey: KEY,
    gate,
    fetch: fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 1,
    logger: createLogger((l) => logs.push(l)),
    ...over,
  });
  return { client, calls, logs, sleeps, gate: gate as ReturnType<typeof openGate> };
}

const ok = (body: unknown) => () => json(200, body);

describe("HttpTmsClient: auth, paths, payloads", () => {
  it("sends Bearer auth and accept header; trims the trailing slash of the base URL", async () => {
    const { client, calls } = setup(ok(SHIPMENT));
    await client.getShipment("DLVS0000001");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(calls[0]!.headers.get("accept")).toBe("application/json");
    expect(calls[0]!.url.href).toBe(`${BASE}/v1/shipments/DLVS0000001`);
    expect(calls[0]!.method).toBe("GET");
  });

  it("refuses construction without base URL or key (no hardcoded fallback)", () => {
    expect(() => new HttpTmsClient({ baseUrl: "", apiKey: KEY, gate: openGate() })).toThrow(/base URL/);
    expect(() => new HttpTmsClient({ baseUrl: BASE, apiKey: "", gate: openGate() })).toThrow(/API key/);
  });

  it("builds list, lookup, shipment and pincode paths with correct query and encoding", async () => {
    const { client, calls } = setup([ok(page([], 2, 3)), ok(page([], 1, null)), ok(SHIPMENT), ok({ pincode: "560001", valid: true, serviceable: true })]);
    await client.listNdr("closed", 2);
    await client.lookupNdr("AB C/1&x=y");
    await client.getShipment("AB C/1?#");
    await client.getPincode("560001");
    expect(calls[0]!.url.pathname).toBe("/v1/ndr");
    expect(Object.fromEntries(calls[0]!.url.searchParams)).toEqual({ status: "closed", page: "2", per_page: "50" });
    expect(calls[1]!.url.searchParams.get("awb")).toBe("AB C/1&x=y");
    expect([...calls[1]!.url.searchParams.keys()]).toEqual(["awb"]);
    expect(calls[2]!.url.pathname).toBe("/v1/shipments/AB%20C%2F1%3F%23");
    expect(calls[2]!.url.search).toBe("");
    expect(calls[3]!.url.pathname).toBe("/v1/pincodes/560001");
  });

  it("rejects a non-digit pincode locally without spending a request", async () => {
    const { client, calls } = setup(ok({}));
    const r = await client.getPincode("56/001");
    expect(r).toMatchObject({ kind: "rejected", status: 400, code: "INVALID_PINCODE_FORMAT" });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["reattempt", "reattempt", { date: "2026-12-26", slot: "morning", note: "n" }],
    ["address_update", "address", { line1: "1 Synthetic Lane", landmark: "Gate 2", city: "Testpur", pincode: "560001" }],
    ["payment_mode", "payment-mode", { mode: "prepaid" }],
    ["rto", "rto", { reason: "customer_requested" }],
    ["opt_out", "opt-out", {}],
  ] as const)("write %s -> POST /v1/shipments/{awb}/%s with JSON body and Idempotency-Key", async (type, route, body) => {
    const { client, calls } = setup(ok(WRITE_RESP));
    const r = await client.write(type, "DLVS 1/2", body, "dr1-key-abc");
    expect(r.kind).toBe("ok");
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url.pathname).toBe(`/v1/shipments/DLVS%201%2F2/${route}`);
    expect(calls[0]!.headers.get("idempotency-key")).toBe("dr1-key-abc");
    expect(calls[0]!.headers.get("content-type")).toBe("application/json");
    expect(calls[0]!.body).toEqual(body);
  });

  it("refuses a write without an idempotency key", async () => {
    const { client, calls } = setup(ok(WRITE_RESP));
    await expect(client.write("reattempt", "DLVS0000001", {}, "")).rejects.toThrow(/idempotency key/);
    expect(calls).toHaveLength(0);
  });

  it("POSTs sandbox NDR creation to /v1/sandbox/ndr", async () => {
    const { client, calls } = setup(() => json(201, { ...NDR, awb: "DLVS0000009" }));
    const r = await client.createSandboxNdr({ reason_code: "CUSTOMER_NOT_REACHABLE", language: "en", customer_name: "Test" });
    expect(r).toMatchObject({ kind: "ok", value: { awb: "DLVS0000009" } });
    expect(calls[0]!.url.pathname).toBe("/v1/sandbox/ndr");
  });
});

describe("HttpTmsClient: normalization and fail-closed parsing", () => {
  it("strips unknown fields from a shipment", async () => {
    const { client } = setup(ok(SHIPMENT));
    const r = await client.getShipment("DLVS0000001");
    expect(r.kind).toBe("ok");
    if (r.kind === "ok") expect("internal_only" in r.value).toBe(false);
  });

  it("missing safety-critical shipment field (opted_out) -> invalid_response", async () => {
    const { opted_out: _, ...bad } = SHIPMENT;
    const { client, calls } = setup(ok(bad));
    expect((await client.getShipment("DLVS0000001")).kind).toBe("invalid_response");
    expect(calls).toHaveLength(1); // not retried
  });

  it("unparseable 2xx body -> invalid_response", async () => {
    const { client } = setup(() => new Response("<html>oops", { status: 200 }));
    expect((await client.getShipment("DLVS0000001")).kind).toBe("invalid_response");
  });

  it("list page: invalid items are counted, valid items kept, items[] may be absent", async () => {
    const { items: _i, ...noItems } = NDR;
    const { awb: _a, ...noAwb } = NDR;
    const { client } = setup(ok(page([NDR, { ...noItems, ndr_id: "ndr_s2" }, noAwb], 1, 2)));
    const r = await client.listNdr("open", 1);
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.value.data.map((d) => d.ndr_id)).toEqual(["ndr_s1", "ndr_s2"]);
    expect(r.value.data[1]!.items).toEqual([]);
    expect(r.value.invalidRecords).toBe(1);
    expect(r.value.next_page).toBe(2);
  });

  it("list envelope without next_page -> invalid_response (cannot paginate safely)", async () => {
    const { client } = setup(ok({ data: [], page: 1, per_page: 50, total: 0 }));
    expect((await client.listNdr("open", 1)).kind).toBe("invalid_response");
  });

  it("lookup: status extracted, empty data -> null", async () => {
    const { client } = setup([ok(page([{ ...NDR, status: "closed" }], 1, null, 1)), ok(page([], 1, null, 0))]);
    const a = await client.lookupNdr("DLVS0000001");
    expect(a).toMatchObject({ kind: "ok", value: { status: "closed", ndr: { ndr_id: "ndr_s1" } } });
    if (a.kind === "ok") expect("status" in a.value!.ndr).toBe(false);
    expect(await client.lookupNdr("UNKNOWN")).toMatchObject({ kind: "ok", value: null });
  });

  it("write 2xx missing opted_out -> uncertain(invalid_response), never ok", async () => {
    const { opted_out: _, ...bad } = WRITE_RESP;
    const { client } = setup(ok(bad));
    expect(await client.write("reattempt", "DLVS0000001", {}, "k1")).toMatchObject({ kind: "uncertain", reason: "invalid_response" });
  });

  it("write: beforeSend runs after the rate slot is granted and stops the request", async () => {
    const order: string[] = [];
    let refuse: string | null = "OPTED_OUT";
    const c = new HttpTmsClient({
      baseUrl: "https://tms.fake.invalid",
      apiKey: "sk_test_FAKE",
      gate: { acquire: async () => (order.push("slot"), { waitMs: 9_000 }), pause: async () => undefined } as never,
      fetch: (async () => (order.push("fetch"), new Response("{}", { status: 500 }))) as unknown as typeof fetch,
    });
    const write = () => c.write("reattempt", "DLVS0000001", {}, "k1", async () => (order.push("check"), refuse));
    expect(await write()).toMatchObject({ kind: "not_sent", code: "OPTED_OUT" });
    expect(order).toEqual(["slot", "check"]);
    refuse = null;
    expect(await write()).toMatchObject({ kind: "uncertain" });
    expect(order).toEqual(["slot", "check", "slot", "check", "fetch"]);
  });

  it("write: Idempotent-Replay header -> replayed=true", async () => {
    const { client } = setup([() => json(200, WRITE_RESP, { "Idempotent-Replay": "true" }), ok(WRITE_RESP)]);
    expect(await client.write("reattempt", "DLVS0000001", {}, "k1")).toMatchObject({ kind: "ok", replayed: true });
    expect(await client.write("reattempt", "DLVS0000001", {}, "k2")).toMatchObject({ kind: "ok", replayed: false });
  });

  it("prepaid write keeps payment_link exactly as the TMS returned it", async () => {
    const link = "https://pay.fake.invalid/l/abc123";
    const { client } = setup(ok({ ...WRITE_RESP, payment_mode: "PREPAID_PENDING", payment_link: link }));
    const r = await client.write("payment_mode", "DLVS0000001", { mode: "prepaid" }, "k1");
    expect(r.kind === "ok" && r.response.payment_link).toBe(link);
  });

  it("parseRetryAfter handles seconds, junk and absence", () => {
    expect(parseRetryAfter("44")).toBe(44);
    expect(parseRetryAfter(" 1.2 ")).toBe(2);
    expect(parseRetryAfter("soon")).toBeNull();
    expect(parseRetryAfter(null)).toBeNull();
  });
});

describe("HttpTmsClient: sanitized errors and logs", () => {
  it("401 -> rejected with code only; key, AWB, phone and message never appear in result or logs", async () => {
    const { client, logs } = setup(() => err(401, "UNAUTHORIZED"));
    const r = await client.getShipment("DLVS0000001");
    expect(r).toMatchObject({ kind: "rejected", status: 401, code: "UNAUTHORIZED" });
    const blob = JSON.stringify(r) + logs.join("\n");
    expect(logs.length).toBeGreaterThan(0);
    for (const s of [KEY, "Bearer", "DLVS0000001", "+919999999999", "synthetic UNAUTHORIZED"]) expect(blob).not.toContain(s);
  });

  it("logs of a failing write contain op/status/code but no body, path or key", async () => {
    const { client, logs } = setup(() => err(422, "BAD_PINCODE"));
    await client.write("address_update", "DLVS0000001", { line1: "1 Synthetic Lane", landmark: "Gate", city: "Testpur", pincode: "560001" }, "k1");
    const blob = logs.join("\n");
    expect(blob).toContain("write_address_update");
    expect(blob).toContain("BAD_PINCODE");
    for (const s of [KEY, "Synthetic Lane", "560001", "DLVS0000001", "/v1/"]) expect(blob).not.toContain(s);
  });

  it("metrics snapshot holds counters only", async () => {
    const { client } = setup([() => err(500, "INTERNAL"), ok(SHIPMENT)]);
    await client.getShipment("DLVS0000001");
    const m = client.metrics.snapshot();
    expect(m).toMatchObject({ requests: 2, responses5xx: 1, responses2xx: 1, retries: 1 });
    expect(JSON.stringify(m)).not.toContain(KEY);
  });
});

describe("HttpTmsClient: GET retries", () => {
  it("retries 5xx with bounded exponential backoff, then succeeds", async () => {
    const { client, calls, sleeps } = setup([() => err(500, "INTERNAL"), () => err(503, "INTERNAL"), ok(SHIPMENT)]);
    const r = await client.getShipment("DLVS0000001");
    expect(r.kind).toBe("ok");
    expect(r.diag?.attempts).toBe(3);
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([250, 500]); // random()=1 -> upper bound of full jitter
  });

  it("full jitter: backoff is random() * min(cap, base*2^n)", async () => {
    const { client, sleeps } = setup([() => err(500, "INTERNAL"), () => err(500, "INTERNAL"), ok(SHIPMENT)], { random: () => 0.5 });
    await client.getShipment("DLVS0000001");
    expect(sleeps).toEqual([125, 250]);
  });

  it("gives up after readMaxAttempts and reports a retryable error", async () => {
    const { client, calls, sleeps } = setup(() => err(500, "INTERNAL"), { readMaxAttempts: 4, backoffCapMs: 600 });
    const r = await client.getShipment("DLVS0000001");
    expect(r).toMatchObject({ kind: "error", retryable: true, status: 500, code: "INTERNAL" });
    expect(calls).toHaveLength(4);
    expect(sleeps).toEqual([250, 500, 600]); // capped
  });

  it("network errors are retried, then reported with code NETWORK", async () => {
    const { client, calls } = setup(() => {
      throw new TypeError("fetch failed");
    }, { readMaxAttempts: 3 });
    expect(await client.getShipment("DLVS0000001")).toMatchObject({ kind: "error", code: "NETWORK" });
    expect(calls).toHaveLength(3);
    expect(client.metrics.networkErrors).toBe(3);
  });

  it("timeouts abort the request and are retried, then reported with code TIMEOUT", async () => {
    const hang: Handler = () => new Promise<Response>(() => undefined);
    const calls: number[] = [];
    const client = new HttpTmsClient({
      baseUrl: BASE,
      apiKey: KEY,
      gate: openGate(),
      timeoutMs: 15,
      readMaxAttempts: 2,
      sleep: async () => undefined,
      fetch: ((_: unknown, init?: RequestInit) => {
        calls.push(1);
        return new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
          void hang;
        });
      }) as typeof fetch,
    });
    expect(await client.getShipment("DLVS0000001")).toMatchObject({ kind: "error", code: "TIMEOUT" });
    expect(calls).toHaveLength(2);
    expect(client.metrics.timeouts).toBe(2);
  });

  it.each([400, 401, 403, 409, 422])("never retries an ordinary %i", async (status) => {
    const { client, calls, sleeps } = setup(() => err(status, "X"));
    expect(await client.getShipment("DLVS0000001")).toMatchObject({ kind: "rejected", status });
    expect(calls).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
  });

  it("404 -> not_found, not retried", async () => {
    const { client, calls } = setup(() => err(404, "NOT_FOUND"));
    expect((await client.getShipment("NOPE")).kind).toBe("not_found");
    expect(calls).toHaveLength(1);
  });

  it("429 pauses the gate for Retry-After and retries through the gate", async () => {
    const { client, calls, gate } = setup([() => err(429, "RATE_LIMITED", { "Retry-After": "7" }), ok(SHIPMENT)]);
    const r = await client.getShipment("DLVS0000001");
    expect(r.kind).toBe("ok");
    expect(gate.pauses).toEqual([7]);
    expect(gate.acquires).toHaveLength(2); // every retry reacquires
    expect(calls).toHaveLength(2);
  });

  it("429 with a Retry-After beyond the inline limit is returned, not waited out", async () => {
    const { client, calls, gate } = setup(() => err(429, "RATE_LIMITED", { "Retry-After": "120" }));
    expect(await client.getShipment("DLVS0000001")).toMatchObject({ kind: "rate_limited", retryAfterSeconds: 120 });
    expect(calls).toHaveLength(1);
    expect(gate.pauses).toEqual([120]); // the key is still paused for everyone
  });

  it("429 retries are bounded", async () => {
    const { client, calls } = setup(() => err(429, "RATE_LIMITED", { "Retry-After": "1" }), { max429Retries: 2 });
    expect((await client.getShipment("DLVS0000001")).kind).toBe("rate_limited");
    expect(calls).toHaveLength(3);
  });

  it("with a real gate, the retry after 429 is not sent before Retry-After elapses", async () => {
    const clock = new VirtualClock(1_000_000);
    const gate = new InMemoryRateGate(stage2LimiterConfig(20), clock.now, clock.sleep);
    const times: number[] = [];
    const queue: Handler[] = [() => err(429, "RATE_LIMITED", { "Retry-After": "44" }), ok(SHIPMENT)];
    const client = new HttpTmsClient({
      baseUrl: BASE, apiKey: KEY, gate, now: clock.now, sleep: clock.sleep,
      fetch: (async () => {
        times.push(clock.now());
        return queue.shift()!({} as never);
      }) as typeof fetch,
    });
    const r = await clock.run(client.getShipment("DLVS0000001"));
    expect(r.kind).toBe("ok");
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(44_000);
  });
});

describe("HttpTmsClient: writes are never retried blindly", () => {
  it("timeout -> uncertain(timeout), exactly one attempt", async () => {
    const calls: number[] = [];
    const client = new HttpTmsClient({
      baseUrl: BASE, apiKey: KEY, gate: openGate(), timeoutMs: 15,
      fetch: ((_: unknown, init?: RequestInit) => {
        calls.push(1);
        return new Promise<Response>((_r, rej) => init?.signal?.addEventListener("abort", () => rej(new DOMException("t", "TimeoutError"))));
      }) as typeof fetch,
    });
    expect(await client.write("reattempt", "DLVS0000001", {}, "k1")).toMatchObject({ kind: "uncertain", reason: "timeout" });
    expect(calls).toHaveLength(1);
  });

  it("network error -> uncertain(network), one attempt", async () => {
    const { client, calls } = setup(() => {
      throw new TypeError("reset");
    });
    expect(await client.write("reattempt", "DLVS0000001", {}, "k1")).toMatchObject({ kind: "uncertain", reason: "network" });
    expect(calls).toHaveLength(1);
  });

  it("5xx -> uncertain(server_error), one attempt", async () => {
    const { client, calls, sleeps } = setup(() => err(500, "INTERNAL"));
    expect(await client.write("rto", "DLVS0000001", { reason: "r" }, "k1")).toMatchObject({ kind: "uncertain", reason: "server_error" });
    expect(calls).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
  });

  it("429 -> rate_limited (definitely not applied), gate paused, one attempt", async () => {
    const { client, calls, gate } = setup(() => err(429, "RATE_LIMITED", { "Retry-After": "12" }));
    expect(await client.write("reattempt", "DLVS0000001", {}, "k1")).toMatchObject({ kind: "rate_limited", retryAfterSeconds: 12 });
    expect(calls).toHaveLength(1);
    expect(gate.pauses).toEqual([12]);
  });

  it("4xx -> rejected with the TMS code (e.g. 409 OPTED_OUT)", async () => {
    const { client } = setup(() => err(409, "OPTED_OUT"));
    expect(await client.write("reattempt", "DLVS0000001", {}, "k1")).toMatchObject({ kind: "rejected", status: 409, code: "OPTED_OUT" });
  });
});

describe("HttpTmsClient: webhook registration guard", () => {
  it.each([
    ["", "INVALID_URL"],
    ["not a url", "INVALID_URL"],
    ["http://hooks.realhost.dev/x", "HTTPS_REQUIRED"],
    ["https://localhost/x", "HOST_NOT_ALLOWED"],
    ["https://example.com/hook", "HOST_NOT_ALLOWED"],
    ["https://127.0.0.1/hook", "HOST_NOT_ALLOWED"],
    ["https://api.internal/hook", "HOST_NOT_ALLOWED"],
    ["https://hooks.realhost.dev/x", "HOST_NOT_ALLOWLISTED"],
  ])("refuses %j (%s) without calling the TMS", async (url, reason) => {
    const { client, calls } = setup(ok({}), { allowedWebhookHosts: [] });
    expect(await client.registerWebhook(url)).toEqual({ kind: "refused", reason });
    expect(calls).toHaveLength(0);
  });

  it("registers only an allow-listed https host", async () => {
    expect(webhookUrlProblem("https://hooks.realhost.dev/x", ["hooks.realhost.dev"])).toBeNull();
    const { client, calls } = setup(ok({}), { allowedWebhookHosts: ["hooks.realhost.dev"] });
    expect((await client.registerWebhook("https://hooks.realhost.dev/x")).kind).toBe("registered");
    expect(calls[0]!.url.pathname).toBe("/v1/webhooks");
    expect(calls[0]!.body).toEqual({ url: "https://hooks.realhost.dev/x" });
  });
});

describe("Shared per-key budget (fake clock, parallel requests)", () => {
  function sharedClients(clock: VirtualClock, gate: RateGate, failEvery: number) {
    const times: number[] = [];
    let n = 0;
    const fetchImpl = (async () => {
      times.push(clock.now());
      n++;
      // Deterministic failures: every `failEvery`-th request is a 500.
      return n % failEvery === 0 ? err(500, "INTERNAL") : json(200, SHIPMENT);
    }) as typeof fetch;
    const mk = (priority: "interactive" | "background") =>
      new HttpTmsClient({ baseUrl: BASE, apiKey: KEY, gate, priority, fetch: fetchImpl, now: clock.now, sleep: clock.sleep, random: () => 0.5 });
    return { times, a: mk("interactive"), b: mk("background") };
  }

  it("two client instances on one key never exceed 20 requests in any 60 s window, failures and retries included", async () => {
    const clock = new VirtualClock(5_000_000);
    const gate = new InMemoryRateGate(stage2LimiterConfig(20), clock.now, clock.sleep);
    const { times, a, b } = sharedClients(clock, gate, 4);
    const work = Promise.all([
      ...Array.from({ length: 30 }, () => a.getShipment("DLVS0000001")),
      ...Array.from({ length: 30 }, () => b.getShipment("DLVS0000001")),
    ]);
    const results = await clock.run(work);
    expect(results.every((r) => r.kind === "ok")).toBe(true);
    expect(times.length).toBeGreaterThan(60); // retries happened and were counted
    expect(maxInWindow(times, 60_000)).toBeLessThanOrEqual(20);
    expect(a.metrics.retries + b.metrics.retries).toBe(times.length - 60);
  });

  it("different keys have separate budgets", async () => {
    const clock = new VirtualClock(0);
    const g1 = new InMemoryRateGate(stage2LimiterConfig(20), clock.now, clock.sleep);
    const g2 = new InMemoryRateGate(stage2LimiterConfig(20), clock.now, clock.sleep);
    const k1 = sharedClients(clock, g1, 1_000_000);
    const k2 = sharedClients(clock, g2, 1_000_000);
    await clock.run(Promise.all([...Array.from({ length: 15 }, () => k1.a.getShipment("A")), ...Array.from({ length: 15 }, () => k2.a.getShipment("B"))]));
    // Each key alone fits 15 interactive requests in the first window with zero wait.
    expect(k1.times.every((t) => t === 0)).toBe(true);
    expect(k2.times.every((t) => t === 0)).toBe(true);
  });

  it("an interactive request is not stuck behind a background flood, and background still progresses", async () => {
    const clock = new VirtualClock(0);
    const gate = new InMemoryRateGate(stage2LimiterConfig(20), clock.now, clock.sleep);
    const { a, b } = sharedClients(clock, gate, 1_000_000);
    const bgDone: number[] = [];
    const flood = Array.from({ length: 40 }, () => b.getShipment("BG").then(() => bgDone.push(clock.now())));
    let interactiveAt = -1;
    const fg = (async () => {
      await clock.sleep(1);
      await a.getShipment("FG");
      interactiveAt = clock.now();
    })();
    await clock.run(Promise.all([...flood, fg]));
    expect(interactiveAt).toBeLessThan(1_000); // served from the interactive reserve
    expect(bgDone.filter((t) => t < 60_000).length).toBe(15); // background got its share in window 1
    expect(bgDone).toHaveLength(40);
  });
});
