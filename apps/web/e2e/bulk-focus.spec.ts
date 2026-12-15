// Task 2.7 review fix (WCAG 2.4.11), on the `perf` seed: a row J brings into view is never under the bulk
// bar, which wraps to two rows on a phone.
import { expect, openPerf, PERF_TIMEOUT_MS, perfSeed, personAs, test } from "./fixtures";

test.describe.configure({ timeout: PERF_TIMEOUT_MS });

for (const width of [390, 1440]) {
  test(`at ${width} wide, a J-focused row is never under the bulk bar`, async ({ browser, request }) => {
    const seed = perfSeed();
    const a = await personAs(browser, request, seed.ownerUserId, { viewport: { width, height: 844 } });
    try {
      const page = a.page;
      await openPerf(page, `/w/${seed.slug}/issues?project=${seed.projectKey}`);
      await page.getByRole("main").getByRole("heading", { level: 1 }).click();
      await page.keyboard.press("j");
      await page.keyboard.press("x");
      const bar = page.getByRole("toolbar", { name: /selected$/ });
      await expect(bar).toBeVisible();
      // How far the focused row reaches under the bar (0 or less: clear of it).
      const overlap = () =>
        page.evaluate(() => {
          const row = document.querySelector("[data-focused]")?.getBoundingClientRect();
          const toolbar = document.querySelector('[role="toolbar"][aria-label$="selected"]')?.getBoundingClientRect();
          return row === undefined || toolbar === undefined ? Infinity : row.bottom - toolbar.top;
        });
      for (let i = 0; i < 24; i++) {
        await page.keyboard.press("j");
        await expect.poll(overlap).toBeLessThanOrEqual(0);
      }
    } finally {
      await a.context.close();
    }
  });
}

for (const width of [390, 1440]) {
  test(`at ${width} wide, the board's bulk bar leaves the last card visible`, async ({ browser, request }) => {
    const seed = perfSeed();
    const a = await personAs(browser, request, seed.ownerUserId, { viewport: { width, height: 844 } });
    try {
      const page = a.page;
      await openPerf(page, `/w/${seed.slug}/issues?project=${seed.projectKey}`);
      await page.getByRole("group", { name: "Layout" }).getByRole("button", { name: "Board" }).click();
      const todo = page.locator('section[data-column-id$=":Todo"]');
      await expect(todo.locator("[data-card-id]").first()).toBeVisible();
      await page.getByRole("main").getByRole("heading", { level: 1 }).click();
      await page.keyboard.press("j");
      await page.keyboard.press("x");
      const bar = page.getByRole("toolbar", { name: /selected$/ });
      await expect(bar).toBeVisible();

      // The column scrolled to its end: its last card ends above the bar.
      await todo.scrollIntoViewIfNeeded();
      const total = Number(await todo.getByRole("heading").locator(".tabular-nums").innerText());
      const list = todo.getByRole("list");
      await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
      const last = todo.locator(`[data-index="${total - 1}"] [data-card-id]`);
      await expect(last).toBeVisible();
      await expect
        .poll(async () => {
          await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
          const card = (await last.boundingBox())!;
          const toolbar = (await bar.boundingBox())!;
          return card.y + card.height - toolbar.y;
        })
        .toBeLessThanOrEqual(0);
    } finally {
      await a.context.close();
    }
  });
}
