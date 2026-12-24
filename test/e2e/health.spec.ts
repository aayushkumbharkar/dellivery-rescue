import { expect, test } from "@playwright/test";

test("status page renders API health from the Worker", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Dellivery Rescue" })).toBeVisible();
  await expect(page.getByTestId("health")).toHaveText("ok");
  // .env.example holds placeholders, so readiness must honestly report "no".
  await expect(page.getByTestId("ready")).toHaveText("no");
});

test("evaluator API is absent by default", async ({ request }) => {
  const res = await request.post("/api/eval/conversations", { data: { awb: "A", tms_api_key: "k" } });
  expect(res.status()).toBe(404);
});
