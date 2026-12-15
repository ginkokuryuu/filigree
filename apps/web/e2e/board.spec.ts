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
    await expect(a.page.locator("section[data-column-id]")).toHaveCount(7);
    expect(await a.page.locator("section[data-column-id]").evaluateAll((els) => els.map((e) => e.getAttribute("data-column-id")))).toEqual([
      "backlog:Backlog",
      "unstarted:Todo",
      "started:In Progress",
      "started:Review",
      "started:Feedback",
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

test("a card dropped in a column's empty space lands in that column", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    await openBoard(a.page);
    // One card on the board: the filter box narrows it to one key, so the Canceled column is empty space.
    const card = column(a.page, "Done").locator("[data-card-id]").first();
    const issueId = (await card.getAttribute("data-card-id"))!;
    const key = (await card.getByRole("link").getAttribute("aria-label"))!.split(" ")[0]!;
    await a.page.getByRole("searchbox", { name: "Filter issues" }).fill(key);
    await expect(a.page.locator("[data-card-id]")).toHaveCount(1);
    await expect(column(a.page, "Canceled").locator("[data-card-id]")).toHaveCount(0);
    // The board scrolls sideways: bring the last column into view before pointing at it.
    await column(a.page, "Canceled").scrollIntoViewIfNeeded();

    const from = (await a.page.locator(`[data-card-id="${issueId}"]`).boundingBox())!;
    const to = (await column(a.page, "Canceled").boundingBox())!;
    await a.page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await a.page.mouse.down();
    await a.page.mouse.move(from.x + from.width / 2 + 20, from.y + from.height / 2 + 10, { steps: 5 });
    // Low in the column, far below where any card would be.
    await a.page.mouse.move(to.x + to.width / 2, to.y + to.height * 0.8, { steps: 15 });
    await a.page.mouse.up();
    await expect(column(a.page, "Canceled").locator(`[data-card-id="${issueId}"]`)).toBeVisible();
    await expect(column(a.page, "Done").locator("[data-card-id]")).toHaveCount(0);
  } finally {
    await a.context.close();
  }
});

test("in manual order a card moves with Alt+arrows and from its menu, without dragging", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    const sent: { t: string; tx?: { ops: { patch?: Record<string, unknown> }[] } }[] = [];
    a.page.on("websocket", (ws) =>
      ws.on("framesent", (frame) => {
        if (typeof frame.payload === "string" && frame.payload.startsWith("{")) sent.push(JSON.parse(frame.payload));
      }),
    );
    await openBoard(a.page);
    await a.page.getByRole("button", { name: /^Display/ }).click();
    await a.page.getByRole("menuitemradio", { name: "Manual" }).click();
    await expect(a.page.getByRole("menuitemradio", { name: "Manual" })).toHaveAttribute("aria-checked", "true");
    await a.page.keyboard.press("Escape");
    await expect(a.page.getByRole("menu")).toHaveCount(0);

    const backlog = column(a.page, "Backlog");
    const order = () => backlog.locator("[data-card-id]").evaluateAll((els) => els.slice(0, 3).map((e) => e.getAttribute("data-card-id")));
    const [first, second, third] = (await order()) as [string, string, string];

    // Keyboard: Alt+↑ on the second card's link puts it first, and the focus stays on it.
    const link = backlog.locator(`[data-card-id="${second}"]`).getByRole("link");
    await link.focus();
    await a.page.keyboard.press("Alt+ArrowUp");
    await expect.poll(order).toEqual([second, first, third]);
    await expect(link).toBeFocused();
    // A placement only: the patch sets sortOrder alone.
    const placed = sent.filter((m) => m.t === "tx").at(-1)!;
    expect(Object.keys(placed.tx!.ops[0]!.patch!)).toEqual(["sortOrder"]);

    // Single pointer: the card's Move menu. The top card cannot move up.
    const moved = backlog.locator(`[data-card-id="${second}"]`);
    await moved.hover();
    await moved.getByRole("button", { name: /^Move / }).click();
    await expect(a.page.getByRole("menuitem", { name: /Move up/ })).toBeDisabled();
    await a.page.getByRole("menuitem", { name: /Move down/ }).click();
    await expect.poll(order).toEqual([first, second, third]);
  } finally {
    await a.context.close();
  }
});

test("the drag hint does not move the cards", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    await openBoard(a.page);
    // Outside manual order, dragging a card within its own column shows the hint.
    const todo = column(a.page, "Todo");
    const dragged = todo.locator('[data-index="0"] [data-card-id]');
    const next = todo.locator('[data-index="1"] [data-card-id]');
    const from = (await dragged.boundingBox())!;
    const before = (await next.boundingBox())!;

    await a.page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await a.page.mouse.down();
    await a.page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2 + 10, { steps: 5 });
    await a.page.mouse.move(from.x + from.width / 2, from.y + from.height + 20, { steps: 10 });
    const hint = todo.getByText("Order by Manual (Display) to place cards by hand.");
    await expect(hint).toBeVisible();
    const during = (await next.boundingBox())!;
    await a.page.mouse.up();

    expect(during.y).toBe(before.y);
    expect(during.x).toBe(before.x);
    await expect(hint).toHaveCount(0);
  } finally {
    await a.context.close();
  }
});
