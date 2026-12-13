// Task 2.5, on the `perf` seed: the board, one virtualized column per state, and dragging a card to
// another column.
import type { Page } from "@playwright/test";
import { expect, openPerf, PERF_TIMEOUT_MS, perfSeed, personAs, test } from "./fixtures";

test.describe.configure({ timeout: PERF_TIMEOUT_MS });

/** Opens the perf project and switches it to the board (a per-browser display setting). */
async function openBoard(page: Page): Promise<void> {
  const seed = perfSeed();
  await openPerf(page, `/w/${seed.slug}/issues?project=${seed.projectKey}`);
  await page.getByRole("group", { name: "Layout" }).getByRole("button", { name: "Board" }).click();
  await expect(page.locator("[data-column-id]").first()).toBeVisible();
}

const column = (page: Page, name: string) => page.getByRole("region").locator(`section[data-column-id$=":${name}"]`);

test("board column for Done is virtualized", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    await openBoard(a.page);
    const done = column(a.page, "Done");
    await expect(done.locator("[data-card-id]").first()).toBeVisible();
    const total = Number(await done.getByRole("heading").locator(".tabular-nums").innerText());
    expect(total).toBeGreaterThan(1000);
    expect(await done.locator("[data-card-id]").count()).toBeLessThan(60);
    // Every state is a column, in workflow order.
    await expect(a.page.locator("section[data-column-id]")).toHaveCount(5);
    expect(await a.page.locator("section[data-column-id]").evaluateAll((els) => els.map((e) => e.getAttribute("data-column-id")))).toEqual([
      "backlog:Backlog",
      "unstarted:Todo",
      "started:In Progress",
      "completed:Done",
      "canceled:Canceled",
    ]);
    // Scrolling the column to its end brings its last cards in, still only a window of them.
    await done.getByRole("list").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(done.locator(`[data-index="${total - 1}"]`)).toBeVisible();
    expect(await done.locator("[data-card-id]").count()).toBeLessThan(60);
  } finally {
    await a.context.close();
  }
});

test("dragging a card to In Progress changes its state in a second browser", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  const b = await personAs(browser, request, seed.memberUserId);
  try {
    await openBoard(a.page);
    const card = column(a.page, "Todo").locator("[data-card-id]").first();
    const issueId = (await card.getAttribute("data-card-id"))!;
    const key = (await card.getByRole("link").getAttribute("aria-label"))!.split(" ")[0]!;
    // B watches the issue's page.
    await openPerf(b.page, `/w/${seed.slug}/issue/${key}`);
    await expect(b.page.getByRole("button", { name: "Status: Todo" })).toBeVisible();

    const from = (await card.boundingBox())!;
    const to = (await column(a.page, "In Progress").boundingBox())!;
    await a.page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await a.page.mouse.down();
    await a.page.mouse.move(from.x + from.width / 2 + 20, from.y + from.height / 2 + 10, { steps: 5 });
    await a.page.mouse.move(to.x + to.width / 2, to.y + 200, { steps: 15 });
    await a.page.mouse.up();

    await expect(column(a.page, "In Progress").locator(`[data-card-id="${issueId}"]`)).toBeVisible();
    await expect(column(a.page, "Todo").locator(`[data-card-id="${issueId}"]`)).toHaveCount(0);
    await expect(b.page.getByRole("button", { name: "Status: In Progress" })).toBeVisible({ timeout: 15_000 });
  } finally {
    await Promise.all([a.context.close(), b.context.close()]);
  }
});
