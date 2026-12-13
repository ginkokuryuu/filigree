import { expect, test } from "@playwright/test";

// Regression: with `not_found_handling: "single-page-application"`, the assets layer answers browser
// navigations (Sec-Fetch-Mode: navigate, Accept: text/html) with index.html before the Worker runs,
// unless `assets.run_worker_first` lists the API paths. This broke the OAuth redirects and callbacks.
test("a browser navigation to an API route reaches the Worker, not the SPA", async ({ page }) => {
  const res = await page.goto("/api/auth/providers");
  expect(res?.status()).toBe(200);
  expect(res?.headers()["content-type"]).toContain("application/json");
  const body = JSON.parse(await page.locator("body").innerText()) as { providers: unknown };
  expect(Array.isArray(body.providers)).toBe(true);
});
