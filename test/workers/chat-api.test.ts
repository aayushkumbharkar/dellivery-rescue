/**
 * Stage 5 customer chat API inside workerd (local D1, real Durable Objects, fake TMS, synthetic data).
 * A chat link is the only credential: verified on every request, scoped to one tenant + conversation.
 */
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { SlotLimiter } from "../../src/domain/ratelimit/slot-limiter";
import { stage2LimiterConfig } from "../../src/tms/rate-gate";
import { keyGateStub } from "../../src/worker/tms/durable-rate-gate";
import { createChatLink } from "../../src/worker/chat/link";
import { handleMessage, startConversation, submitStructuredAddress } from "../../src/worker/conversations/service";
import { ensureTenant } from "../../src/worker/tms/client-factory";
import type { ChatView } from "../../src/shared/contracts/chat";
import { SENTINEL } from "../support/sentinels";
import { nextCounter, post, rig } from "./support/eval-rig";

type Body = ChatView & { error?: { code: string; message: string } };

async function chat(reason = "CUSTOMER_NOT_REACHABLE", language: "en" | "hi" | "ta" = "en") {
  const r = rig();
  const n = r.api.addNdr(r.ndr({ reason_code: reason, customer: { name: "Synthetic Person", phone: `+9198${String(nextCounter()).slice(-8).padStart(8, "0")}`, preferred_language: language } }));
  const id = (await r.start(n.awb)).body.conversation_id;
  const token = await createChatLink(r.e.CHAT_LINK_SECRET!, { tenantId: r.tenant, conversationId: id }, r.clock.now() + 60_000_000);
  const call = async (path: string, body?: unknown, t: string | null = token) => {
    const init: RequestInit = body === undefined ? {} : post(body);
    const headers = new Headers(init.headers);
    if (t !== null) headers.set("authorization", `Bearer ${t}`);
    const res = await r.app.request(`/api/chat${path}`, { ...init, headers }, r.e);
    return { status: res.status, headers: res.headers, body: (await res.json()) as Body };
  };
  /** A fresh minute of the per-key TMS budget (the DO uses the wall clock). */
  const minutePasses = async () => {
    const { stub } = await keyGateStub(env.TMS_KEY_GATE, r.e.IDENTITY_HMAC_KEY!, r.key);
    await runInDurableObject(stub, async (gate, state) => {
      (gate as unknown as { limiter: SlotLimiter }).limiter = new SlotLimiter(stage2LimiterConfig(20));
      await state.storage.delete("limiter");
    });
  };
  return {
    ...r,
    minutePasses,
    n,
    id,
    token,
    call,
    view: () => call("/conversation"),
    send: (text: string) => call("/messages", { text }),
    address: (a: Record<string, string>) => call("/address", a),
    stop: () => call("/stop", {}),
  };
}

const last = (v: ChatView) => v.messages.at(-1)!.text;
const ADDRESS = { line1: "Flat 7, Synthetic Heights", landmark: "Paper Lantern Cafe", pincode: "560037" };

describe("chat API: the link is verified on every request", () => {
  it("rejects a missing, tampered or expired link on every route, and writes nothing", async () => {
    const c = await chat();
    const tampered = `${c.token.slice(0, -2)}${c.token.endsWith("AA") ? "BB" : "AA"}`;
    const routes: [string, unknown?][] = [["/conversation"], ["/messages", { text: "tomorrow morning" }], ["/address", ADDRESS], ["/stop", {}]];
    for (const [path, body] of routes) {
      for (const t of [null, tampered, "garbage"]) {
        const res = await c.call(path, body, t);
        expect(res.status, `${path} ${t}`).toBe(401);
        expect(res.body.error!.code).toBe("LINK_INVALID");
      }
    }
    c.clock.advance(60_000_000);
    const late = await c.view();
    expect(late.status).toBe(401);
    expect(late.body).toEqual({ error: { code: "LINK_EXPIRED", message: expect.any(String) } });
    expect(c.api.writes()).toHaveLength(0);
  });

  it("a validly signed link for another tenant cannot reach the conversation", async () => {
    const c = await chat();
    const other = await createChatLink(c.e.CHAT_LINK_SECRET!, { tenantId: "tnt_someone_else", conversationId: c.id }, c.clock.now() + 1000);
    const res = await c.call("/conversation", undefined, other);
    expect(res.status).toBe(404);
    expect(res.body.error!.code).toBe("CONVERSATION_NOT_FOUND");
  });

  it("answers 503 when the service secrets are incomplete", async () => {
    const c = await chat();
    const res = await c.app.request("/api/chat/conversation", { headers: { authorization: `Bearer ${c.token}` } }, { ...c.e, CHAT_LINK_SECRET: "" });
    expect(res.status).toBe(503);
  });
});

describe("chat API: conversation and verified actions", () => {
  it("shows customer-safe history, then readback, then 'Done' only after the verified write", async () => {
    const c = await chat();
    const v = await c.view();
    expect(v.status).toBe(200);
    expect(v.headers.get("cache-control")).toBe("no-store");
    expect(v.body).toMatchObject({ phase: "open", language: "en", addressExpected: false });
    expect(v.body.brand).toBe(c.n.brand);
    expect(v.body.messages.map((m) => Object.keys(m).sort())).toEqual([["at", "from", "id", "language", "text"]]);
    expect(JSON.stringify(v.body)).not.toContain(c.tenant);
    expect(JSON.stringify(v.body)).not.toContain(c.n.customer.phone);

    const t1 = await c.send("please come tomorrow evening");
    expect(t1.body.phase).toBe("confirm");
    expect(last(t1.body)).toMatch(/Is that correct\?$/);
    expect(c.api.writes()).toHaveLength(0);

    const t2 = await c.send("Yes, correct");
    expect(t2.body.phase).toBe("done");
    expect(last(t2.body)).toMatch(/^Done/);
    expect(c.api.writes(c.n.awb)).toHaveLength(1);
    expect(t2.body.messages.map((m) => m.from)).toEqual(["agent", "customer", "agent", "customer", "agent"]);
  });

  it("never reports success for a write that could not be verified", async () => {
    const c = await chat();
    await c.send("please come tomorrow evening");
    c.api.tms.injectWriteFault("server_error_before_apply", "server_error_before_apply", "server_error_before_apply", "server_error_before_apply");
    const t = await c.send("Yes, correct");
    expect(t.body.phase).not.toBe("done");
    expect(t.body.messages.some((m) => /^Done/.test(m.text))).toBe(false);
  });

  it("serves a production 'chat' channel conversation the same way", async () => {
    const r = rig();
    const n = r.api.addNdr(r.ndr());
    const tenantId = "tnt_prod_chat_suite";
    await ensureTenant(env.DB, tenantId, "production", "Synthetic", r.clock.now(), "TMS_TENANT_ID");
    const s = await startConversation(r.e, r.deps, { tenantId, tenantKind: "production", apiKey: r.key, awb: n.awb, channel: "chat" });
    if (s.kind !== "ok") throw new Error(s.code);
    const token = await createChatLink(r.e.CHAT_LINK_SECRET!, { tenantId, conversationId: s.conversationId }, r.clock.now() + 1000);
    const res = await r.app.request("/api/chat/conversation", { headers: { authorization: `Bearer ${token}` } }, r.e);
    expect(((await res.json()) as ChatView).messages).toHaveLength(1);
  });

  it("validates bodies and reports field names only", async () => {
    const c = await chat();
    for (const body of [{}, { text: "" }, { text: "   " }, { text: 7 }]) {
      const res = await c.call("/messages", body);
      expect(res.status).toBe(400);
      expect(res.body.error!.code).toBe("BAD_REQUEST");
    }
    expect((await c.call("/messages", { text: "x".repeat(4001) })).body.error!.code).toBe("MESSAGE_TOO_LONG");
    const bad = await c.address({ ...ADDRESS, pincode: "56A" });
    expect(bad.status).toBe(400);
    expect(bad.body.error!.message).toContain("pincode");
    expect(bad.body.error!.message).not.toContain("56A");
  });

  it("STOP opts out, confirms once, and nothing further is sent", async () => {
    const c = await chat();
    const s = await c.stop();
    expect(s.status).toBe(200);
    expect(s.body.phase).toBe("stopped");
    expect(last(s.body)).toMatch(/unsubscribed/i);
    expect(c.api.writes(c.n.awb).map((w) => w.actionType)).toEqual(["opt_out"]);
    const count = s.body.messages.length;
    const after = await c.send("please come tomorrow");
    expect(after.body.phase).toBe("stopped");
    expect(after.body.messages).toHaveLength(count + 1); // only the customer's own message
    expect((await c.address(ADDRESS)).body.error!.code).toBe("ADDRESS_NOT_EXPECTED");
  });

  it("STOP after a completed conversation is recorded and shown as stopped", async () => {
    const c = await chat();
    await c.send("please come tomorrow evening");
    await c.send("Yes, correct");
    expect((await c.stop()).body.phase).toBe("stopped");
  });
});

describe("chat API: structured address form", () => {
  it("is offered for an address NDR; the values reach the TMS after confirmation and never the model", async () => {
    const c = await chat("ADDRESS_ISSUE");
    expect((await c.view()).body.addressFields).toEqual(["line1", "landmark", "pincode"]);
    const calls = c.spy.requests.length;
    const t = await c.address(ADDRESS);
    expect(t.status).toBe(200);
    expect(t.body.phase).toBe("confirm");
    for (const value of Object.values(ADDRESS)) expect(last(t.body)).toContain(value);
    expect(c.spy.requests).toHaveLength(calls);
    expect(c.api.writes()).toHaveLength(0);

    const done = await c.send("Yes, correct");
    expect(done.body.phase).toBe("done");
    expect(c.api.tms.shipments.get(c.n.awb)!.address).toMatchObject(ADDRESS);
    expect(c.spy.requests).toHaveLength(calls);
    for (const value of [ADDRESS.line1, ADDRESS.landmark, ADDRESS.pincode]) {
      expect(c.logs.join("\n")).not.toContain(value);
      expect(JSON.stringify(c.spy.requests)).not.toContain(value);
    }
  });

  it("any address is one turn: one readback, within the interactive TMS budget, no model call", async () => {
    const c = await chat("ADDRESS_ISSUE");
    const calls = c.spy.requests.length;
    const before = c.api.requests.length;
    const values = { line1: "Rose Villa", landmark: SENTINEL.landmark, pincode: "560037" };
    const t = await c.address(values);
    expect(t.status).toBe(200);
    expect(t.body.phase).toBe("confirm");
    expect(t.body.messages.map((m) => m.from)).toEqual(["agent", "customer", "agent"]);
    for (const value of Object.values(values)) expect(last(t.body)).toContain(value);
    // eligibility before and before-reply (2 reads each) + one serviceability check
    expect(c.api.requests.length - before).toBe(5);
    expect(c.spy.requests).toHaveLength(calls);
    expect(c.api.writes()).toHaveLength(0);
  });

  it("a concurrent turn that changes the awaited field records nothing from the form", async () => {
    const c = await chat("ADDRESS_ISSUE");
    let form: ReturnType<typeof submitStructuredAddress> | undefined;
    const deps = {
      ...c.deps,
      beforeCommit: async () => void (form ??= submitStructuredAddress(c.e, c.deps, c.tenant, c.id, { pincode: "560037" })),
    };
    // Unparsable address text: the turn moves the conversation to "awaiting line1" while the form waits.
    await handleMessage(c.e, deps, c.tenant, c.id, "Flat 9 sector 4 something road");
    expect(await form!).toMatchObject({ kind: "error", status: 409, code: "TURN_SUPERSEDED" });
    const v = (await c.view()).body;
    expect(v).toMatchObject({ phase: "collecting", addressFields: ["line1", "landmark", "pincode"] });
    expect(v.messages).toHaveLength(3);
    expect(v.messages.map((m) => m.text).join()).not.toContain("560037");
  });

  it("keeps the customer's language: Latin address text does not switch a Tamil chat to English", async () => {
    const c = await chat("ADDRESS_ISSUE", "ta");
    const t = await c.address(ADDRESS);
    expect(t.body.language).toBe("ta");
    expect(last(t.body)).toContain("உறுதிப்படுத்த");
  });

  it("after an unserviceable pincode asks for the pincode only, then completes", async () => {
    const c = await chat("ADDRESS_ISSUE");
    c.api.tms.unserviceable.add("999999");
    const t = await c.address({ ...ADDRESS, pincode: "999999" });
    expect(t.body).toMatchObject({ phase: "collecting", addressFields: ["pincode"] });
    const u = await c.address({ pincode: "560037" });
    expect(u.body.phase).toBe("confirm");
    expect(last(u.body)).toContain(ADDRESS.line1);
  });

  it("can replace a pending readback, and is refused once the conversation is finished", async () => {
    const c = await chat();
    await c.send("please come tomorrow evening");
    const t = await c.address(ADDRESS);
    expect(t.body.phase).toBe("confirm");
    await c.send("Yes, correct");
    expect(c.api.writes(c.n.awb).map((w) => w.actionType)).toEqual(["address_update"]);
    const late = await c.address(ADDRESS);
    expect(late.status).toBe(409);
    expect(late.body.error!.code).toBe("ADDRESS_NOT_EXPECTED");
  });

  it("requires every field the conversation still needs", async () => {
    const c = await chat("ADDRESS_ISSUE");
    const res = await c.address({ pincode: "560037" });
    expect(res.status).toBe(400);
    expect(res.body.error!.message).toContain("line1");
    expect((await c.view()).body.messages).toHaveLength(1);
  });
});
