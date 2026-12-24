import { expect, test } from "@playwright/test";

test("status page renders API health from the Worker", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dellivery Rescue" })).toBeVisible();
  await expect(page.getByTestId("health")).toHaveText("ok");
  // config/smoke.env holds fake but valid-shaped keys (no TMS key): ready.
  // Placeholder/missing keys -> 503 is covered in test/workers/api.test.ts.
  await expect(page.getByTestId("ready")).toHaveText("yes");
});

test("evaluator API is absent by default", async ({ request }) => {
  const res = await request.post("/api/eval/conversations", { data: { awb: "A", tms_api_key: "k" } });
  expect(res.status()).toBe(404);
});
