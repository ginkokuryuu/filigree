import { expect, test } from "@playwright/test";

test("serves the web app and the health endpoint", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveTitle("Filigree");
  await expect(page.getByRole("heading", { name: "Filigree" })).toBeVisible();
  const r = await page.request.get("/api/health");
  expect(r.ok()).toBe(true);
});

test("falls back to the SPA for deep links", async ({ page }) => {
  await page.goto("/w/x/issues");
  await expect(page).toHaveTitle("Filigree");
  // No route matches yet, so no heading; React still mounts and renders the router's not-found UI.
  await expect(page.locator("#root")).not.toBeEmpty();
});
