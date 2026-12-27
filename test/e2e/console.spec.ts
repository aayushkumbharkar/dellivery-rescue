/**
 * Stage 6 Ops console, end to end: real browser -> wrangler dev (real Worker, local D1, Durable
 * Objects, MockProvider) -> the synthetic fake TMS over HTTP. A PRODUCTION tenant this time, as
 * deployed: the cron creates it, the TMS webhook ingests the cases, and the operators are created by
 * scripts/provision-operator.mjs. Fake committed keys only; own port and temporary D1 state.
 */
import { expect, test, type Page } from "@playwright/test";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { addDays, istDate, istWeekday, systemClock } from "../../src/domain/time/ist";
import { hmacSha256Hex } from "../../src/domain/privacy/crypto";
import { FakeTmsApi } from "../support/fake-tms-api";
import { syntheticNdr } from "../support/fake-tms-http";

const PORT = 8790;
// The session cookie is Secure: browsers accept it over http only on localhost.
const BASE = `http://localhost:${PORT}`;
const TENANT = "tnt_e2e_ops";

const api = new FakeTmsApi(systemClock);
let tms: Server;
let worker: ChildProcess | undefined;
let dir = "";
let webhook = "";
let serial = 8_000_000;
const keys: Record<"ops_agent" | "ops_lead", string> = { ops_agent: "", ops_lead: "" };

const pageErrors: string[] = [];
const watch = (page: Page) => page.on("pageerror", (e) => pageErrors.push(e.message));
test.beforeEach(({ page }) => {
  pageErrors.length = 0;
  watch(page);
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

  dir = mkdtempSync(path.join(tmpdir(), "dr-ops-e2e-"));
  const smoke = readFileSync("config/smoke.env", "utf8");
  const value = (name: string) => new RegExp(`^${name}=(.+)$`, "m").exec(smoke)![1]!.trim();
  const overrides: Record<string, string> = {
    EVAL_API_ENABLED: "false",
    TMS_TENANT_ID: TENANT,
    TMS_API_KEY: "sk_test_FAKE_e2e_ops",
    TMS_BASE_URL: `http://127.0.0.1:${(tms.address() as AddressInfo).port}`,
  };
  const envFile = path.join(dir, "ops-e2e.env");
  writeFileSync(envFile, `${smoke.split("\n").filter((l) => !(l.split("=")[0]! in overrides)).join("\n")}\n${Object.entries(overrides).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);
  const state = path.join(dir, "state");
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "DB", "--local", "--persist-to", state], { stdio: "ignore", env: { ...process.env, CI: "1" } });
  worker = spawn("npx", ["wrangler", "dev", "--env-file", envFile, "--port", String(PORT), "--ip", "127.0.0.1", "--inspector-port", "9332", "--persist-to", state], { stdio: "ignore", detached: true });
  await expect.poll(() => fetch(`http://127.0.0.1:${PORT}/api/health`).then((r) => r.status, () => 0), { timeout: 120_000 }).toBe(200);
  expect((await fetch(`http://127.0.0.1:${PORT}/cdn-cgi/local/scheduled`)).status).toBe(200); // creates the tenant
  webhook = `http://127.0.0.1:${PORT}/api/webhooks/tms/${TENANT}/${await hmacSha256Hex(value("WEBHOOK_SECRET"), `tms_webhook:v1|${TENANT}`)}`;
  for (const role of ["ops_agent", "ops_lead"] as const) {
    const out = execFileSync("node", ["scripts/provision-operator.mjs", "--tenant", TENANT, "--email", `${role}@ops.test`, "--name", `Synthetic ${role}`, "--role", role, "--persist-to", state], {
      env: { ...process.env, CI: "1", IDENTITY_HMAC_KEY: value("IDENTITY_HMAC_KEY") },
      stdio: ["ignore", "pipe", "ignore"],
    }).toString();
    keys[role] = /drk_\S+/.exec(out)![0];
  }
});

test.afterAll(async () => {
  if (worker?.pid) process.kill(-worker.pid, "SIGTERM");
  tms?.closeAllConnections();
  tms?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const PHONE = "+919812345670";
/** A failed delivery reported by the TMS webhook. */
async function ingest(reason = "CUSTOMER_NOT_REACHABLE", language = "en") {
  const n = api.addNdr(syntheticNdr(++serial, { reason_code: reason, customer: { name: "Synthetic Person", phone: PHONE.slice(0, -4) + String(serial).slice(-4), preferred_language: language } }));
  expect((await fetch(webhook, { method: "POST", body: JSON.stringify({ awb: n.awb, n: serial }) })).status).toBe(202);
  return n;
}
async function signIn(page: Page, role: "ops_agent" | "ops_lead") {
  await page.goto(`${BASE}/console`);
  await page.getByLabel("Access key").fill(keys[role]);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText(`Synthetic ${role} (${role})`)).toBeVisible();
}
/** Applies one AWB filter until the webhook's background ingest is visible, then opens the case. */
async function openCase(page: Page, awb: string) {
  await page.getByLabel("AWB").fill(awb);
  await expect(async () => {
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(page.getByText("1 case(s)")).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByRole("button", { name: awb, exact: true }).click();
  await expect(page.getByRole("heading", { name: new RegExp(awb) })).toBeVisible();
}
/** Starts the case's chat and opens its link as the customer, in a separate browser context. */
async function customerChat(page: Page): Promise<Page> {
  await page.getByRole("button", { name: /create (chat )?link/i }).click();
  const link = page.getByLabel("Customer chat link");
  await expect(link).toHaveValue(new RegExp(`^${BASE}/c#`));
  const customer = await (await page.context().browser()!.newContext()).newPage();
  watch(customer);
  await customer.goto(await link.inputValue());
  await expect(customer.locator('.chat-msg[data-from="agent"]')).toHaveCount(1);
  return customer;
}
const say = async (customer: Page, text: string) => {
  await customer.locator(".chat-composer input").fill(text);
  await customer.locator('.chat-composer button[type="submit"]').click();
};

test("a wrong access key signs nobody in; signing out ends the session", async ({ page }) => {
  await page.goto(`${BASE}/console`);
  await page.getByLabel("Access key").fill("drk_wrong");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toContainText("Sign in required");
  await signIn(page, "ops_agent");
  await page.reload();
  await expect(page.getByText("Synthetic ops_agent (ops_agent)")).toBeVisible();
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByLabel("Access key")).toBeVisible();
  await page.reload();
  await expect(page.getByLabel("Access key")).toBeVisible();
});

test("queue filters narrow the list", async ({ page }) => {
  const a = await ingest("ADDRESS_ISSUE", "hi");
  const b = await ingest("COD_NOT_READY", "ta");
  await signIn(page, "ops_agent");
  const rowFor = (awb: string) => page.getByRole("button", { name: awb, exact: true });
  await expect(async () => {
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(rowFor(b.awb)).toBeVisible({ timeout: 1_000 });
    await expect(rowFor(a.awb)).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  const only = async (name: string, value: string, shown: string, hidden: string) => {
    await page.locator(`select[name="${name}"]`).selectOption(value);
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(rowFor(hidden)).toHaveCount(0);
    await expect(rowFor(shown)).toBeVisible();
    await page.locator(`select[name="${name}"]`).selectOption("");
  };
  await only("reason", "ADDRESS_ISSUE", a.awb, b.awb);
  await only("language", "ta", b.awb, a.awb);
  await page.locator('select[name="escalated"]').selectOption("true");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText("0 case(s)")).toBeVisible();
  await page.locator('select[name="escalated"]').selectOption("");
  await page.locator('input[name="from"]').fill("2020-01-01");
  await page.locator('input[name="to"]').fill("2020-01-02");
  await page.getByRole("button", { name: "Apply" }).click();
  await expect(page.getByText("0 case(s)")).toBeVisible();
});

test("lead starts the chat, the customer confirms a booking, and the console shows it verified", async ({ page }) => {
  const n = await ingest();
  await signIn(page, "ops_lead");
  await openCase(page, n.awb);
  const customer = await customerChat(page);
  await expect(page.getByText("Chat started.")).toBeVisible();
  await say(customer, "please come tomorrow evening");
  await expect(customer.getByTestId("chat-status")).toHaveAttribute("data-phase", "confirm");
  expect(api.writes(n.awb)).toHaveLength(0);
  await customer.getByRole("button", { name: "Yes, correct", exact: true }).click();
  await expect(customer.getByTestId("chat-status")).toHaveAttribute("data-phase", "done");
  expect(api.writes(n.awb).map((w) => w.actionType)).toEqual(["reattempt"]);
  // No click: the open case refreshes itself.
  await expect(page.getByText(/Case: resolved \(reattempt_scheduled\)/)).toBeVisible({ timeout: 15_000 });
  const timeline = page.locator("ol");
  for (const e of ["conversation_started", "readback_sent", "customer_confirmed", "action_verified"]) await expect(timeline).toContainText(e);

  await page.getByRole("button", { name: "Metrics" }).click();
  const metric = (name: RegExp) => page.getByRole("row", { name });
  await expect(metric(/^Contact attempted/)).toContainText(/[1-9]/);
  await expect(metric(/^Resolved/)).toContainText(/[1-9]/);
  await expect(metric(/^Rescued/)).toContainText("n/a");
  await expect(metric(/^Rescue rate/)).toContainText("n/a");
  await expect(metric(/^Resolution time/)).toContainText("min");
});

test("takeover: messages pass both ways, the agent stays silent, release hands the chat back", async ({ page }) => {
  test.setTimeout(150_000);
  const n = await ingest();
  await signIn(page, "ops_lead");
  await openCase(page, n.awb);
  const customer = await customerChat(page);
  await page.getByRole("button", { name: "Take over" }).click();
  await expect(page.getByText("You have the conversation.")).toBeVisible();

  await page.getByLabel("Message to the customer").fill("Hello, I am from the support team. Which day suits you?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByText("Saved to the conversation.")).toBeVisible();
  await expect(customer.locator('.chat-msg[data-from="team"]')).toContainText("I am from the support team", { timeout: 15_000 });
  await expect(customer.getByTestId("chat-status")).toHaveAttribute("data-phase", "with_team");

  await say(customer, "tomorrow evening please");
  await expect(page.locator("li", { hasText: "tomorrow evening please" })).toBeVisible({ timeout: 15_000 }); // arrives by itself
  await expect(customer.locator('.chat-msg[data-from="agent"]')).toHaveCount(1); // the opener only

  await page.getByLabel("Message to the customer").fill("You will get a full refund");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("must not mention refunds");
  await expect(customer.locator(".chat-log")).not.toContainText("refund");

  await page.getByRole("button", { name: "Release" }).click();
  await expect(page.getByText("Released.")).toBeVisible();
  await say(customer, "tomorrow evening please");
  // All cases of the tenant share one TMS key (20 requests a minute). When it is spent the turn is refused,
  // nothing is recorded and the text goes back into the box: the customer sends it again.
  await expect(async () => {
    const send = customer.locator('.chat-composer button[type="submit"]');
    if (await send.isEnabled()) await send.click();
    await expect(customer.locator(".chat-log")).toContainText("Is that correct?", { timeout: 5_000 });
  }).toPass({ timeout: 90_000 });
  await expect(customer.locator(".chat-msg.customer")).toHaveCount(2); // one during the takeover, one after: refused sends left nothing
  await expect(customer.getByTestId("chat-status")).toHaveAttribute("data-phase", "confirm");
  expect(api.writes(n.awb)).toHaveLength(0);
});

test("STOP during a takeover ends operator messages too", async ({ page }) => {
  const n = await ingest();
  await signIn(page, "ops_lead");
  await openCase(page, n.awb);
  const customer = await customerChat(page);
  await page.getByRole("button", { name: "Take over" }).click();
  await expect(page.getByText("You have the conversation.")).toBeVisible();
  await say(customer, "STOP");
  await expect(customer.getByTestId("chat-status")).toHaveAttribute("data-phase", "stopped");
  await page.getByLabel("Message to the customer").fill("Are you sure?");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("opted out");
  expect(api.writes(n.awb).map((w) => w.actionType)).toEqual(["opt_out"]);
  await page.getByRole("button", { name: "Create chat link" }).click();
  await expect(page.getByRole("alert")).toContainText("opted out");
  await expect(page.getByLabel("Customer chat link")).toHaveCount(0);
});

test("an operator booking is written once, verified, and shown in the ledger", async ({ page }) => {
  const n = await ingest();
  await signIn(page, "ops_agent");
  await openCase(page, n.awb);
  let date = addDays(istDate(Date.now()), 1);
  if (istWeekday(date) === 0) date = addDays(date, 1); // never a Sunday
  await page.getByLabel("Reattempt date").fill(date);
  await page.getByLabel("Slot").selectOption("evening");
  await page.getByRole("button", { name: "Book reattempt" }).dblclick();
  await expect(page.getByRole("row", { name: /reattempt.*verified.*operator/ })).toHaveCount(1);
  expect(api.writes(n.awb)).toHaveLength(1);
});

test("personal details are masked; only a lead can reveal them or create a link", async ({ page }) => {
  const n = await ingest();
  await signIn(page, "ops_agent");
  await openCase(page, n.awb);
  await expect(page.getByText("Customer (masked)")).toBeVisible();
  for (const v of [n.customer.name, n.customer.phone, n.address.line1]) await expect(page.locator("main")).not.toContainText(v);
  await expect(page.getByRole("button", { name: "Reveal personal details" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /create (chat )?link/i })).toHaveCount(0);
  await page.getByRole("button", { name: "Sign out" }).click();
  await signIn(page, "ops_lead");
  await openCase(page, n.awb);
  await page.getByLabel("Reason for reveal").selectOption("customer_callback");
  await page.getByRole("button", { name: "Reveal personal details" }).click();
  await expect(page.getByText("this access is audited")).toBeVisible();
  await expect(page.locator("main")).toContainText(n.customer.name);
});
