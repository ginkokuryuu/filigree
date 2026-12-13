import { expect, test } from "@playwright/test";

test("serves the web app and the health endpoint", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle("Filigree");
  // Signed out: `/` sends the visitor to the sign-in card, headed with the product name.
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByRole("heading", { name: "Filigree" })).toBeVisible();
  const r = await page.request.get("/api/health");
  expect(r.ok()).toBe(true);
});

test("falls back to the SPA for deep links", async ({ page }) => {
  await page.goto("/w/x/issues");
  await expect(page).toHaveTitle("Filigree");
  // The SPA mounts for any path; signed out, it goes on to sign-in.
  await expect(page.locator("#root")).not.toBeEmpty();
  await expect(page).toHaveURL(/\/sign-in$/);
});
