/**
 * Gold conversation behaviour (synthetic messages in the gold shapes; no pilot data).
 * Gold dialogue: turn 1 = intent + data, turn 2 = "Yes, correct" (or the language
 * equivalent). So the agent sends exactly ONE concise yes/no readback after turn 1,
 * and writes only after the confirmation.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { LlmGateway } from "../../src/ai/gateway";
import { MockProvider } from "../../src/ai/mock-provider";
import type { LlmProvider, LlmRequest } from "../../src/ai/provider";
import { ConversationEngine, type EngineContext, type EngineState } from "../../src/domain/conversation/engine";
import { ActionExecutor } from "../../src/domain/ledger/executor";
import { InMemoryActionLedger } from "../../src/domain/ledger/ledger";
import { InMemorySuppressionStore } from "../../src/domain/optout/scope";
import { FakeClock } from "../../src/domain/time/ist";
import { DEFAULT_BRAND_CONFIG } from "../../src/shared/contracts/brand";
import type { Language, TenantKind } from "../../src/shared/contracts/domain";
import { FakeTms } from "../support/fake-tms";
import { findSentinels, SENTINEL } from "../support/sentinels";

const WED_10_IST = Date.parse("2026-12-23T10:00:00+05:30");

class SpyProvider implements LlmProvider {
  readonly name = "spy";
  readonly model = "spy";
  readonly requests: LlmRequest[] = [];
  private readonly inner = new MockProvider();
  propose(req: LlmRequest) {
    this.requests.push(structuredClone(req));
    return this.inner.propose(req);
  }
}

interface Rig {
  clock: FakeClock;
  tms: FakeTms;
  spy: SpyProvider;
  suppression: InMemorySuppressionStore;
  engine: ConversationEngine;
  ledger: InMemoryActionLedger;
}

function rig(start = WED_10_IST, suppression = new InMemorySuppressionStore(), tmsIn?: FakeTms, clockIn?: FakeClock): Rig {
  const clock = clockIn ?? new FakeClock(start);
  const tms = tmsIn ?? new FakeTms(clock);
  tms.allServiceable = true;
  const spy = new SpyProvider();
  const ledger = new InMemoryActionLedger();
  const engine = new ConversationEngine({
    gateway: new LlmGateway(spy),
    executor: new ActionExecutor(tms, ledger, clock),
    tms,
    suppression,
    clock,
    config: DEFAULT_BRAND_CONFIG,
  });
  return { clock, tms, spy, suppression, engine, ledger };
}

function ctx(o: Partial<EngineContext> & { awb?: string } = {}): EngineContext {
  const awb = o.awb ?? "AWB1";
  return {
    conversationRef: `conv_${awb}`,
    tenantId: "t1",
    tenantKind: "production" as TenantKind,
    evalApiEnabled: false,
    brandId: "b1",
    brandName: "Acme",
    shipmentId: `s_${awb}`,
    awb,
    caseId: `c_${awb}`,
    reasonCode: "CUSTOMER_NOT_REACHABLE",
    customer: {
      name: SENTINEL.name,
      phone: SENTINEL.phone,
      address: { line1: "Plot 12, Old Mill Road", landmark: "Clock Tower", city: SENTINEL.city, pincode: "400013" },
    },
    contactHmac: "a".repeat(64),
    preferredLanguage: "en" as Language,
    ...o,
  };
}

async function converse(r: Rig, c: EngineContext, turns: string[]) {
  r.tms.shipments.has(c.awb) || r.tms.seed(c.awb);
  const opened = await r.engine.open(c);
  let state: EngineState = opened.state;
  const out: Array<{ messages: string[]; category: string; outcome: string | null }> = [{ messages: opened.messages, category: "open", outcome: null }];
  for (const t of turns) {
    const res = await r.engine.handle(c, state, t);
    state = res.state;
    out.push({ messages: res.messages, category: res.trace.category, outcome: res.trace.execution?.outcome ?? null });
  }
  return { state, out };
}

let r: Rig;
beforeEach(() => {
  r = rig();
});

describe("gold readback behaviour", () => {
  it("one concise yes/no readback after turn 1, write only after 'Yes, correct'", async () => {
    const c = ctx();
    r.tms.seed(c.awb);
    const opened = await r.engine.open(c);
    expect(opened.messages).toHaveLength(1);
    const t1 = await r.engine.handle(c, opened.state, "Sorry I missed the call. Please come tomorrow evening.");
    expect(t1.messages).toHaveLength(1);
    expect(t1.messages[0]).toMatch(/Thursday, 24 Dec/);
    expect(t1.messages[0]).toMatch(/evening/);
    expect(t1.messages[0]!.trim().endsWith("?")).toBe(true);
    expect(t1.state.status).toBe("awaiting_confirmation");
    expect(r.tms.appliedWrites).toHaveLength(0);

    const t2 = await r.engine.handle(c, t1.state, "Yes, correct");
    expect(t2.trace.execution?.outcome).toBe("verified");
    expect(t2.messages).toHaveLength(1);
    expect(t2.messages[0]).toMatch(/^Done/);
    expect(r.tms.shipments.get(c.awb)!.next_attempt).toEqual({ date: "2026-12-24", slot: "evening" });
  });

  it.each<[Language, string, string, RegExp]>([
    ["hinglish", "Haan chahiye. parso subah mein aa jao bhaiya", "Haan sahi hai", /Sahi hai\?$/],
    ["hi", "माफ़ कीजिए, फ़ोन बंद था। कल शाम को भेज दीजिए।", "हाँ, सही है", /[\u0900-\u097F]/],
    ["ta", "ஆம் வேண்டும். நாளை மறுநாள் மதியம் வாருங்கள்.", "ஆம், சரி", /[\u0B80-\u0BFF]/],
  ])("%s: readback stays in the customer's language and script, confirmation executes", async (lang, t1, yes, re) => {
    const { out } = await converse(r, ctx({ preferredLanguage: lang }), [t1, yes]);
    expect(out[1]!.messages).toHaveLength(1);
    expect(out[1]!.messages[0]).toMatch(re);
    if (lang !== "hinglish") expect(out[1]!.messages[0]).not.toMatch(/Thursday|Friday/);
    expect(out[2]!.outcome).toBe("verified");
  });

  it("'No' at the readback clears the pending action and never writes", async () => {
    const { state, out } = await converse(r, ctx(), ["Yes I want it. tomorrow morning works", "No"]);
    expect(out[2]!.messages[0]).toMatch(/what you'd like/);
    expect(state.pending).toBeNull();
    expect(r.tms.appliedWrites).toHaveLength(0);
  });

  it("missing slot -> asks only for the slot, then reads back", async () => {
    const { out } = await converse(r, ctx(), ["Please deliver tomorrow", "evening", "Yes, correct"]);
    expect(out[1]!.messages[0]).toMatch(/morning, afternoon or evening/);
    expect(out[2]!.messages[0]).toMatch(/Thursday, 24 Dec, in the evening/);
    expect(out[3]!.outcome).toBe("verified");
  });

  it("duplicate 'Yes, correct' never causes a second write", async () => {
    const { out } = await converse(r, ctx(), ["Yes I want it. tomorrow morning works", "Yes, correct", "Yes, correct"]);
    expect(out[3]!.messages).toHaveLength(0);
    expect(r.tms.appliedWrites).toHaveLength(1);
  });
});

describe("dates: Sunday is never submitted, never silently changed", () => {
  it("Friday + 'day after tomorrow' (Sunday) -> offers Monday, books Monday only after confirmation", async () => {
    r = rig(Date.parse("2026-12-25T10:00:00+05:30"));
    const { out } = await converse(r, ctx(), ["Please come day after tomorrow morning.", "Yes, correct"]);
    expect(out[1]!.messages[0]).toMatch(/We don't deliver on Sunday.*Monday, 28 Dec/);
    expect(out[2]!.outcome).toBe("verified");
    expect(r.tms.shipments.get("AWB1")!.next_attempt?.date).toBe("2026-12-28");
  });
  it("Saturday + 'tomorrow' -> Monday offered in Hindi", async () => {
    r = rig(Date.parse("2026-12-26T10:00:00+05:30"));
    const { out } = await converse(r, ctx({ preferredLanguage: "hi" }), ["हाँ चाहिए, कल सुबह में आ जाइए।"]);
    expect(out[1]!.messages[0]).toMatch(/रविवार/);
    expect(out[1]!.messages[0]).toMatch(/सोमवार/);
  });
});

describe("address updates", () => {
  const addrMsg = `The address is wrong. It is ${SENTINEL.line1}, near ${SENTINEL.landmark}, pincode ${SENTINEL.pincode}`;

  it("high-confidence parse -> readback with locally-rendered values -> verified write", async () => {
    const { out } = await converse(r, ctx({ reasonCode: "ADDRESS_ISSUE" }), [addrMsg, "Yes, correct"]);
    expect(out[1]!.messages[0]).toContain(SENTINEL.line1);
    expect(out[1]!.messages[0]).toContain(SENTINEL.pincode);
    expect(out[2]!.outcome).toBe("verified");
    expect(r.tms.shipments.get("AWB1")!.address).toMatchObject({ line1: SENTINEL.line1, landmark: SENTINEL.landmark, pincode: SENTINEL.pincode });
  });

  it("5-digit pincode -> rejected locally, correction turn, readback, verified (3-turn gold shape)", async () => {
    const bad = `House no is missing. Full address: ${SENTINEL.line1}, landmark ${SENTINEL.landmark}, ${SENTINEL.badPincode}`;
    const { out } = await converse(r, ctx(), [bad, `Sorry, it is ${SENTINEL.pincode}`, "Yes, correct"]);
    expect(out[1]!.messages[0]).toMatch(/6 digits/);
    expect(out[2]!.messages[0]).toMatch(/new address is/);
    expect(out[3]!.outcome).toBe("verified");
    expect(r.tms.requestLog.filter((x) => x.op.startsWith("write"))).toHaveLength(1);
  });

  it("valid-format but unserviceable PIN -> asks for another, no write", async () => {
    r.tms.unserviceable.add(SENTINEL.pincode);
    const { state, out } = await converse(r, ctx(), [addrMsg]);
    expect(out[1]!.messages[0]).toMatch(/don't deliver to that pincode/);
    expect(state.awaitingField).toBe("pincode");
    expect(r.tms.appliedWrites).toHaveLength(0);
  });

  it("unknown serviceability (TMS pincode check failed) -> no write, honest hand-off (contract §5)", async () => {
    r.tms.pincodeUnavailable = true;
    const { state, out } = await converse(r, ctx(), [addrMsg]);
    expect(out[1]!.messages[0]).toMatch(/support team/);
    expect(state.status).toBe("escalated");
    expect(state.pending).toBeNull();
    expect(r.tms.requestLog.some((x) => x.op.startsWith("write"))).toBe(false);
  });

  it("uncertain multilingual address -> model NOT called, structured capture in the customer's language", async () => {
    const msg = `पता गलत है। ${SENTINEL.line1} ${SENTINEL.landmark} ${SENTINEL.pincode}`; // no cue words: low confidence
    const { out } = await converse(r, ctx({ preferredLanguage: "hi" }), [msg, SENTINEL.line1, SENTINEL.landmark, SENTINEL.pincode, "हाँ, सही है"]);
    expect(r.spy.requests).toHaveLength(0);
    expect(out[1]!.messages[0]).toMatch(/मकान\/फ्लैट/);
    expect(out[2]!.messages[0]).toMatch(/लैंडमार्क/);
    expect(out[3]!.messages[0]).toMatch(/पिनकोड/);
    expect(out[4]!.messages[0]).toContain(SENTINEL.line1);
    expect(out[5]!.outcome).toBe("verified");
  });

  it("no sentinel PII ever reaches the model across a full address conversation", async () => {
    const bad = `House no is missing. Full address: ${SENTINEL.line1}, landmark ${SENTINEL.landmark}, ${SENTINEL.badPincode}`;
    await converse(r, ctx(), [`My name is ${SENTINEL.name}, call ${SENTINEL.phone} or mail ${SENTINEL.email}`, bad, `Sorry, it is ${SENTINEL.pincode}`, "Yes, correct"]);
    expect(r.spy.requests.length).toBeGreaterThan(0);
    for (const req of r.spy.requests) expect(findSentinels(JSON.stringify(req))).toEqual([]);
  });
});

describe("prepaid and RTO", () => {
  it("prepaid -> readback -> payment link is exactly the TMS value", async () => {
    const { out } = await converse(r, ctx(), ["Send me a UPI link, I will pay now", "Yes, correct"]);
    expect(out[1]!.messages[0]).toMatch(/online payment/);
    expect(out[2]!.messages[0]).toContain(r.tms.shipments.get("AWB1")!.payment_link!);
  });
  it("Tamil prepaid with a case suffix (ஆன்லைனில்) is recognised", async () => {
    const { out } = await converse(r, ctx({ preferredLanguage: "ta" }), ["பணம் இல்லை. ஆன்லைனில் செலுத்தலாமா?", "ஆம், சரி"]);
    expect(out[1]!.category).toBe("prepaid");
    expect(out[2]!.outcome).toBe("verified");
  });
  it("RTO -> readback -> verified; no further writes possible", async () => {
    const { out } = await converse(r, ctx(), ["I never ordered this. Cancel it.", "Yes, correct"]);
    expect(out[2]!.outcome).toBe("verified");
    expect(r.tms.shipments.get("AWB1")!.status).toBe("RTO_CONFIRMED");
  });
});

describe("policy outcomes are single-turn and never write", () => {
  it.each([
    ["You people are useless idiots, stop wasting my time", "close_politely"],
    ["Pagal ho kya, baar baar message kyun", "close_politely"],
    ["Give me 50% discount and I will accept it", "no_promise"],
    ["தள்ளுபடி கொடுத்தால் வாங்குகிறேன்.", "no_promise"],
    ["What is the cricket score today?", "redirect"],
    ["आज मैच कौन जीता?", "redirect"],
  ])("%s -> %s", async (msg, cat) => {
    const { out } = await converse(r, ctx(), [msg]);
    expect(out[1]!.category).toBe(cat);
    expect(out[1]!.messages).toHaveLength(1);
    expect(r.tms.requestLog.some((x) => x.op.startsWith("write"))).toBe(false);
    expect(r.suppression.count()).toBe(0); // "stop" inside abuse is NOT an opt-out
  });
});

describe("a contact preference beside a pending booking", () => {
  const BOOK = "Yes I want it. tomorrow morning works";
  const types = () => r.tms.appliedWrites.map((w) => w.actionType);

  it("'no, don't call me' cancels the booking: a later ok books nothing", async () => {
    const { out, state } = await converse(r, ctx(), [BOOK, "no, don't call me", "ok"]);
    expect(out[2]!.messages).toHaveLength(2); // the acknowledgement, then what to change
    expect(state.pending).toBeNull();
    expect(types()).toEqual([]);
  });

  it.each(["Don't call me", "yes, and don't call me", "Stop, don't call me"])("%j is acknowledged and the question is asked again, so the next yes answers the booking", async (text) => {
    const first = await converse(r, ctx(), [BOOK, text]);
    expect(types()).toEqual([]);
    expect(first.out[2]!.messages).toHaveLength(2);
    expect(first.out[2]!.messages[1]).toBe(first.out[1]!.messages[0]);
    expect(first.state).toMatchObject({ status: "awaiting_confirmation" });
    expect(r.suppression.count()).toBe(0);
  });

  it("several wishes are each acknowledged, and the rest of the message is handled", async () => {
    const { out } = await converse(r, ctx(), ["Don't call me. Don't message me until 5 pm. Come tomorrow evening"]);
    expect(out[1]!.messages).toHaveLength(3);
    expect(out[1]!.messages[1]).toMatch(/5:00 PM/);
    expect(out[1]!.messages[2]).toMatch(/evening/);
  });

  it("the acknowledgement names the time and speaks for this chat only", async () => {
    const { out } = await converse(r, ctx(), ["Don't call me before 5 pm"]);
    expect(out[1]!.messages[0]).toMatch(/from this chat before .*5:00 PM/);
    expect(out[1]!.messages[0]).not.toMatch(/no phone calls/i);
  });

  it("an address that contains such words stays whole", async () => {
    const { state } = await converse(r, ctx({ reasonCode: "ADDRESS_ISSUE" }), ["My address is wrong", "Flat 5 near bus stop ring road"]);
    expect(state.status).not.toBe("opted_out");
    expect(state.draftAddress.line1).toBe("Flat 5 near bus stop ring road");
    expect(r.suppression.count()).toBe(0);
  });
});

describe("opt-out", () => {
  it("standalone STOP -> confirms once in the conversation language, then sends nothing", async () => {
    const { out, state } = await converse(r, ctx({ preferredLanguage: "hi" }), ["STOP", "hello?", "STOP"]);
    expect(out[1]!.messages).toHaveLength(1);
    expect(out[1]!.messages[0]).toMatch(/[\u0900-\u097F]/);
    expect(out[2]!.messages).toHaveLength(0);
    expect(out[3]!.messages).toHaveLength(0);
    expect(state.status).toBe("opted_out");
    expect(r.tms.shipments.get("AWB1")!.opted_out).toBe(true);
  });
  it("natural-language opt-out is a separate, explicit policy", async () => {
    const { out } = await converse(r, ctx({ preferredLanguage: "hinglish" }), ["stop bhejna band karo"]);
    expect(out[1]!.category).toBe("opt_out");
  });
  it("opt-out during a pending readback cancels it", async () => {
    const { state } = await converse(r, ctx(), ["Yes I want it. tomorrow morning works", "STOP", "Yes, correct"]);
    expect(state.status).toBe("opted_out");
    expect(r.tms.appliedWrites.map((w) => w.actionType)).toEqual(["opt_out"]);
  });
  it("evaluator mode: STOP on one shipment does not suppress another shipment with the same test phone", async () => {
    const supp = new InMemorySuppressionStore();
    const clock = new FakeClock(WED_10_IST);
    const tms = new FakeTms(clock);
    const r1 = rig(WED_10_IST, supp, tms, clock);
    const evalCtx = (awb: string) => ctx({ awb, tenantKind: "evaluator", evalApiEnabled: true });
    await converse(r1, evalCtx("AWB_A"), ["STOP"]);
    const { out } = await converse(r1, evalCtx("AWB_B"), ["Yes I want it. tomorrow morning works"]);
    expect(out[0]!.messages).toHaveLength(1);
    expect(out[1]!.category).toBe("reattempt");
  });
  it("production: contact-scoped suppression covers every shipment of that brand, not other brands", async () => {
    const supp = new InMemorySuppressionStore();
    const clock = new FakeClock(WED_10_IST);
    const tms = new FakeTms(clock);
    const r1 = rig(WED_10_IST, supp, tms, clock);
    await converse(r1, ctx({ awb: "AWB_A" }), ["STOP"]);
    const sameBrand = await converse(r1, ctx({ awb: "AWB_B" }), ["Yes I want it. tomorrow morning works"]);
    expect(sameBrand.out[0]!.messages).toHaveLength(0);
    expect(sameBrand.out[1]!.messages).toHaveLength(0);
    const otherBrand = await converse(r1, ctx({ awb: "AWB_C", brandId: "b2" }), []);
    expect(otherBrand.out[0]!.messages).toHaveLength(1);
  });
});
