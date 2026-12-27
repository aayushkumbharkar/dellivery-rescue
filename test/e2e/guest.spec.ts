/** The public demo's way in: home page or sign-in page -> guest console, in a real browser on the simulated TMS. */
import { expect, test } from "@playwright/test";

// The session cookie is Secure: browsers accept it over http only on localhost.
test.use({ baseURL: "http://localhost:8788" });
const NOTICE = "Demo environment: other visitors may see and change the same synthetic cases and conversations. Do not enter real customer details.";

test("without a session, /console offers only the demo", async ({ browser }) => {
  const fresh = await browser.newContext({ baseURL: "http://localhost:8788" });
  const page = await fresh.newPage();
  await page.goto("/console");
  await expect(page.getByRole("button", { name: "Open demo console" })).toBeVisible();
  await expect(page.getByText(NOTICE)).toBeVisible();
  await expect(page.getByRole("main").getByRole("button")).toHaveCount(1);
  await expect(page.locator("form, input")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Ops console" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Try the demo" })).toBeVisible();
  await expect(page.getByText("Operator sign in")).toHaveCount(0);
  await expect(page.getByLabel("Access key")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign in" })).toHaveCount(0);
  await expect(page.locator('a[href*="operator-login"]')).toHaveCount(0);
  await fresh.close();
});

test("a visitor opens the demo console, works a case and signs out without affecting another visitor", async ({ page, browser }) => {
  const started = await page.request.post("/api/demo/chats", { data: { reason: "CUSTOMER_NOT_REACHABLE", language: "en" } });
  const { awb } = (await started.json()) as { awb: string };

  await page.goto("/");
  await expect(page.getByText(NOTICE)).toBeVisible();
  const [entered] = await Promise.all([page.waitForResponse("**/api/console/guest"), page.getByRole("button", { name: "Open demo console" }).click()]);
  expect(entered.status()).toBe(200);
  await expect(page).toHaveURL(/\/console$/);
  await expect(page.getByText(/Demo guest \(ops_agent\)/)).toBeVisible();
  await expect(page.getByText(NOTICE)).toBeVisible();
  await expect(page.getByText(/“Verified” means checked on the simulated TMS/)).toBeVisible();
  const cookie = (await page.context().cookies("http://localhost:8788/api/console")).find((c) => c.name === "dr_ops")!;
  expect(cookie).toMatchObject({ httpOnly: true, secure: true, sameSite: "Strict" });
  expect(await page.evaluate(() => document.cookie + JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain("dr_ops");

  const second = await browser.newContext({ baseURL: "http://localhost:8788" });
  const other = await second.newPage();
  await other.goto("/console");
  await other.getByRole("button", { name: "Open demo console" }).click();
  await expect(other.getByText(/Demo guest \(ops_agent\)/)).toBeVisible();

  await page.getByRole("row", { name: new RegExp(awb) }).getByRole("button").click();
  await expect(page.getByText(/Customer \(masked\)/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Reveal personal details" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /chat link/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Take over" }).click();
  await expect(page.getByText("You have the conversation.")).toBeVisible();
  await page.getByRole("button", { name: "Release" }).click();
  await expect(page.getByText("Released.")).toBeVisible();

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("button", { name: "Open demo console" })).toBeVisible();
  await expect(page.getByLabel("Access key")).toHaveCount(0);
  await other.reload();
  await expect(other.getByText(/Demo guest \(ops_agent\)/)).toBeVisible();
  await second.close();
});

test("a limit is explained where it was met: for a new session, and for a change", async ({ page }) => {
  const refuse = (code: string, message: string) => ({ status: 429, headers: { "retry-after": "40" }, json: { error: { code, message } } });
  const session = "The limit for new demo sessions is reached. Open the demo console again in 40 seconds";
  const change = "You have reached the limit for changes in this demo session. Nothing was changed; repeat it in 40 seconds. You can keep reading cases";
  const started = await page.request.post("/api/demo/chats", { data: { reason: "CUSTOMER_NOT_REACHABLE", language: "en" } });
  const { awb } = (await started.json()) as { awb: string };

  await page.route("**/api/console/guest", (r) => r.fulfill(refuse("GUEST_SESSION_LIMIT", session)));
  await page.goto("/console");
  await page.getByRole("button", { name: "Open demo console" }).click();
  await expect(page.getByText(session)).toBeVisible();

  await page.unroute("**/api/console/guest");
  await page.getByRole("button", { name: "Open demo console" }).click();
  await page.getByRole("row", { name: new RegExp(awb) }).getByRole("button").click();
  await page.route("**/takeover", (r) => r.fulfill(refuse("GUEST_CHANGE_LIMIT", change)));
  await page.getByRole("button", { name: "Take over" }).click();
  await expect(page.getByText(change)).toBeVisible();
  await page.unroute("**/takeover");
  await page.getByRole("button", { name: "Take over" }).click();
  await expect(page.getByText("You have the conversation.")).toBeVisible();
});
