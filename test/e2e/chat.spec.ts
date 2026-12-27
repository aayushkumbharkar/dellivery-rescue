/**
 * Stage 5 customer chat, end to end: real browser -> wrangler dev (real Worker,
 * local D1, Durable Objects, MockProvider) -> the synthetic fake TMS over HTTP.
 *
 * The shared webServer (playwright.config.ts) has no TMS, so this file starts its
 * OWN wrangler dev with a temporary env file (the committed fake keys from
 * config/smoke.env plus a local fake TMS URL) and its own temporary D1 state.
 * No real TMS, Cloudflare account or secret is involved.
 */
import { expect, test, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { systemClock } from "../../src/domain/time/ist";
import { createChatLink } from "../../src/worker/chat/link";
import { FakeTmsApi } from "../support/fake-tms-api";
import { syntheticNdr } from "../support/fake-tms-http";

const PORT = 8789;
const BASE = `http://127.0.0.1:${PORT}`;
const TENANT = "tnt_e2e_chat";

const api = new FakeTmsApi(systemClock);
let tms: Server;
let worker: ChildProcess | undefined;
let dir = "";
let linkSecret = "";
let serial = 7_000_000;

test.use({ viewport: { width: 390, height: 844 } });

/** Any uncaught error in the page fails the test. */
const pageErrors: string[] = [];
test.beforeEach(({ page }) => {
  pageErrors.length = 0;
  page.on("pageerror", (e) => pageErrors.push(e.message));
});
test.afterEach(() => expect(pageErrors).toEqual([]));

test.beforeAll(async () => {
  test.setTimeout(180_000);
  tms = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const init: RequestInit = { method: req.method ?? "GET", headers: req.headers as Record<string, string> };
      if (chunks.length) init.body = Buffer.concat(chunks).toString("utf8");
      void api.fetch(`http://tms.local${req.url}`, init).then(async (r) => {
        res.writeHead(r.status, Object.fromEntries(r.headers));
        res.end(await r.text());
      });
    });
  });
  await new Promise<void>((done) => tms.listen(0, "127.0.0.1", done));

  dir = mkdtempSync(path.join(tmpdir(), "dr-chat-e2e-"));
  const smoke = readFileSync("config/smoke.env", "utf8");
  linkSecret = /^CHAT_LINK_SECRET=(.+)$/m.exec(smoke)![1]!.trim();
  const overrides: Record<string, string> = {
    EVAL_API_ENABLED: "true",
    EVAL_TENANT_ID: TENANT,
    TMS_BASE_URL: `http://127.0.0.1:${(tms.address() as AddressInfo).port}`,
  };
  const envFile = path.join(dir, "chat-e2e.env");
  writeFileSync(envFile, `${smoke.split("\n").filter((l) => !(l.split("=")[0]! in overrides)).join("\n")}\n${Object.entries(overrides).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);
  const state = path.join(dir, "state");
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", state], { stdio: "ignore", env: { ...process.env, CI: "1" } });
  // Own process group, so teardown stops exactly what was started here.
  worker = spawn("npx", ["wrangler", "dev", "--env-file", envFile, "--port", String(PORT), "--ip", "127.0.0.1", "--inspector-port", "9331", "--persist-to", state], { stdio: "ignore", detached: true });
  await expect.poll(() => fetch(`${BASE}/api/health`).then((r) => r.status, () => 0), { timeout: 120_000 }).toBe(200);
});

test.afterAll(async () => {
  if (worker?.pid) process.kill(-worker.pid, "SIGTERM");
  tms?.closeAllConnections();
  tms?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

type Lang = "en" | "hinglish" | "hi" | "ta";
const LANGS: Lang[] = ["en", "hinglish", "hi", "ta"];
const SCRIPT: Record<Lang, RegExp> = { en: /^[^\u0900-\u097F\u0B80-\u0BFF]+$/, hinglish: /^[^\u0900-\u097F\u0B80-\u0BFF]+$/, hi: /[\u0900-\u097F]/, ta: /[\u0B80-\u0BFF]/ };
const HTML_LANG: Record<Lang, string> = { en: "en", hinglish: "hi-Latn", hi: "hi", ta: "ta" };
const YES: Record<Lang, string> = { en: "Yes, correct", hinglish: "Haan sahi hai", hi: "हाँ, सही है", ta: "ஆம், சரி" };

const REATTEMPT: Record<Lang, string> = { en: "please come tomorrow morning", hinglish: "kal subah aa jao", hi: "कल सुबह आइए", ta: "நாளை காலை வாருங்கள்" };
const RETURN: Record<Lang, string> = { en: "I don't want it, please return it", hinglish: "mujhe nahi chahiye, wapas le jao", hi: "मुझे नहीं चाहिए", ta: "எனக்கு வேண்டாம்" };
const PREPAID: Record<Lang, string> = { en: "I will pay online", hinglish: "main online payment karunga, link bhejo", hi: "मैं ऑनलाइन भुगतान करूँगा", ta: "ஆன்லைன் கட்டணம் செலுத்துகிறேன்" };

/** One row per NDR reason class; a null reply means the structured address form. */
const CASES: { reason: string; reply: Record<Lang, string> | null; action: string }[] = [
  { reason: "CUSTOMER_NOT_REACHABLE", reply: REATTEMPT, action: "reattempt" },
  { reason: "ADDRESS_ISSUE", reply: null, action: "address_update" },
  { reason: "FUTURE_DELIVERY_REQUESTED", reply: REATTEMPT, action: "reattempt" },
  { reason: "CUSTOMER_REFUSED", reply: RETURN, action: "rto" },
  { reason: "COD_NOT_READY", reply: PREPAID, action: "payment_mode" },
];

const ADDRESS = { line1: "Flat 7, Synthetic Heights", landmark: "Paper Lantern Cafe", pincode: "560037" };

/** A fresh synthetic NDR, a conversation for it (its own key, so its own TMS budget) and a signed link. */
async function newChat(reason: string, language: Lang) {
  const n = api.addNdr(
    syntheticNdr(++serial, { reason_code: reason, customer: { name: "Synthetic Person", phone: `+9198${String(serial).padStart(8, "0")}`, preferred_language: language } }),
  );
  const res = await fetch(`${BASE}/api/eval/conversations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ awb: n.awb, tms_api_key: `sk_test_FAKE_e2e_${serial}` }),
  });
  expect(res.status).toBe(200);
  const { conversation_id } = (await res.json()) as { conversation_id: string };
  const token = await createChatLink(linkSecret, { tenantId: TENANT, conversationId: conversation_id }, Date.now() + 3_600_000);
  return { n, token };
}

const agentMessages = (page: Page) => page.locator('.chat-msg[data-from="agent"] p');
const status = (page: Page) => page.getByTestId("chat-status");

for (const lang of LANGS) {
  for (const c of CASES) {
    test(`${lang} · ${c.reason}: readback, confirm, verified ${c.action}`, async ({ page }, info) => {
      const { n, token } = await newChat(c.reason, lang);
      await page.goto(`${BASE}/c#${token}`);
      await expect(agentMessages(page)).toHaveCount(1);
      await expect(agentMessages(page).last()).toHaveText(SCRIPT[lang]);
      await expect(page.locator("main.chat")).toHaveAttribute("lang", HTML_LANG[lang]);

      if (c.reply) {
        await page.locator(".chat-composer input").fill(c.reply[lang]);
        await page.locator('.chat-composer button[type="submit"]').click();
      } else {
        const form = page.locator(".chat-address");
        for (const [name, value] of Object.entries(ADDRESS)) await form.locator(`input[name="${name}"]`).fill(value);
        await form.locator('button[type="submit"]').click();
      }

      await expect(status(page)).toHaveAttribute("data-phase", "confirm");
      await expect(agentMessages(page)).toHaveCount(2);
      const readback = agentMessages(page).last();
      await expect(readback).toContainText("?");
      await expect(readback).toHaveText(SCRIPT[lang]);
      if (!c.reply) for (const value of Object.values(ADDRESS)) await expect(readback).toContainText(value);
      expect(api.writes(n.awb)).toHaveLength(0);
      if (c.reason === "ADDRESS_ISSUE") await info.attach(`readback-${lang}`, { body: await page.screenshot(), contentType: "image/png" });

      await page.getByRole("button", { name: YES[lang], exact: true }).click();
      await expect(status(page)).toHaveAttribute("data-phase", "done");
      await expect(agentMessages(page)).toHaveCount(3);
      await expect(agentMessages(page).last()).toHaveText(SCRIPT[lang]);
      expect(api.writes(n.awb).map((w) => w.actionType)).toEqual([c.action]);
      if (!c.reply) expect(api.tms.shipments.get(n.awb)!.address).toMatchObject(ADDRESS);
    });
  }
}

test("Stop messages: asks first, opts out once, and removes the composer; /c/<token> works too", async ({ page }) => {
  const { n, token } = await newChat("CUSTOMER_NOT_REACHABLE", "en");
  const requested: string[] = [];
  page.on("request", (q) => requested.push(q.url()));
  await page.goto(`${BASE}/c/${token}`);
  await expect(page).toHaveURL(`${BASE}/c#${token}`);
  await expect(agentMessages(page)).toHaveCount(1);
  expect(requested.filter((u) => u.includes("/api/") && u.includes(token))).toEqual([]);
  await page.getByRole("button", { name: "Stop messages" }).click();
  expect(api.writes(n.awb)).toHaveLength(0);
  await page.getByRole("button", { name: "Yes, stop" }).click();
  await expect(status(page)).toHaveAttribute("data-phase", "stopped");
  await expect(agentMessages(page).last()).toContainText("unsubscribed");
  await expect(page.locator(".chat-composer")).toHaveCount(0);
  expect(api.writes(n.awb).map((w) => w.actionType)).toEqual(["opt_out"]);
  await page.reload();
  await expect(status(page)).toHaveAttribute("data-phase", "stopped");
});

test("an unverified write is never shown as done", async ({ page }) => {
  const { n, token } = await newChat("CUSTOMER_NOT_REACHABLE", "en");
  await page.goto(`${BASE}/c#${token}`);
  await page.locator(".chat-composer input").fill(REATTEMPT.en);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(status(page)).toHaveAttribute("data-phase", "confirm");
  api.tms.injectWriteFault(...Array<"server_error_before_apply">(4).fill("server_error_before_apply"));
  await page.getByRole("button", { name: YES.en, exact: true }).click();
  await expect(status(page)).toHaveAttribute("data-phase", /^(team_follow_up|pending)$/);
  await expect(page.locator(".chat-log")).not.toContainText("Done");
  expect(api.writes(n.awb)).toHaveLength(0);
});

test("a tampered link shows an error and no conversation", async ({ page }) => {
  const { token } = await newChat("CUSTOMER_NOT_REACHABLE", "en");
  await page.goto(`${BASE}/c#${token.slice(0, -3)}zzz`);
  await expect(page.getByRole("alert")).toContainText("not valid");
  await expect(page.locator(".chat-msg")).toHaveCount(0);
  await expect(page.locator(".chat-composer")).toHaveCount(0);
});
