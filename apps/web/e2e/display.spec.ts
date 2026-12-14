// Task 2.5: display settings, the legend strip's filter (Task 2.0 ruling), the urgent mark, and the loading
// states (B-M1, B-M4). On the `perf` seed, except the offline reload, which uses a small team.
import type { Page } from "@playwright/test";
import { expect, headerCount, issuesText, openLive, openPerf, PERF_TIMEOUT_MS, perfSeed, personAs, test } from "./fixtures";

test.describe.configure({ timeout: PERF_TIMEOUT_MS });

const perfList = () => {
  const seed = perfSeed();
  return `/w/${seed.slug}/issues?project=${seed.projectKey}`;
};

const legend = (page: Page) => page.getByRole("navigation", { name: "States" });

test("display settings survive a reload", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    await openPerf(a.page, perfList());
    const display = a.page.getByRole("button", { name: /^Display/ });
    await expect(display).toHaveAccessibleName("Display");
    await display.click();
    await a.page.getByRole("menuitemradio", { name: "Priority" }).first().click();
    await a.page.getByRole("menuitemcheckbox", { name: "Created" }).click();
    await a.page.keyboard.press("Escape");
    // Grouped by priority: the first band is Urgent.
    await expect(a.page.locator("[data-group-id]").first()).toContainText("Urgent");
    await a.page.getByRole("group", { name: "Layout" }).getByRole("button", { name: "Board" }).click();
    await expect(a.page.locator("section[data-column-id]").first()).toBeVisible();

    await a.page.reload();
    await expect(a.page.locator("section[data-column-id]").first()).toBeVisible({ timeout: 30_000 });
    await expect(a.page.getByRole("button", { name: "Display (changed)" })).toBeVisible();
    await a.page.getByRole("group", { name: "Layout" }).getByRole("button", { name: "List" }).click();
    await expect(a.page.locator("[data-group-id]").first()).toContainText("Urgent");
    await a.page.getByRole("button", { name: "Display (changed)" }).click();
    await expect(a.page.getByRole("menuitemcheckbox", { name: "Created" })).toHaveAttribute("aria-checked", "false");
    await expect(a.page.getByRole("menuitemcheckbox", { name: "Key" })).toHaveAttribute("aria-checked", "true");
    // Saved per page: All issues still has the defaults.
    await a.page.keyboard.press("Escape");
    await a.page.getByRole("link", { name: "All issues" }).click();
    await expect(a.page.getByRole("button", { name: "Display", exact: true })).toBeVisible();
  } finally {
    await a.context.close();
  }
});

test("a legend click filters to that state, and a second click removes the filter", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    await openPerf(a.page, perfList());
    await expect(headerCount(a.page)).toHaveText(issuesText(seed.issues));
    const done = legend(a.page).getByRole("button", { name: /^Done, \d+$/ });
    const doneCount = Number((await done.getAttribute("aria-label"))!.split(", ")[1]);

    await done.click();
    await expect(done).toHaveAttribute("aria-pressed", "true");
    await expect(headerCount(a.page)).toHaveText(issuesText(doneCount));
    await expect(a.page.locator("[data-group-id]")).toHaveCount(1);
    await expect(a.page.locator("[data-group-id]")).toContainText("Done");
    // The same clause the Filter menu writes (Task 3.7: into the query bar's text): it shows there, in the bar and in
    // the URL.
    await expect(a.page.getByRole("searchbox", { name: "Filter issues" })).toHaveText("state:Done");
    await expect.poll(() => new URL(a.page.url()).searchParams.get("q")).toBe("state:Done");
    await a.page.getByRole("button", { name: "Filter, 1 active" }).click();
    await a.page.getByRole("menuitem", { name: /Status/ }).hover();
    await expect(a.page.getByRole("menuitemcheckbox", { name: "Done" })).toHaveAttribute("aria-checked", "true");
    await a.page.keyboard.press("Escape");
    await a.page.keyboard.press("Escape");

    await done.click();
    await expect(done).toHaveAttribute("aria-pressed", "false");
    await expect(headerCount(a.page)).toHaveText(issuesText(seed.issues));
    // Unfiltered, the list jumps to the Done group.
    await expect(a.page.getByRole("button", { name: "Collapse Done" })).toBeFocused();
  } finally {
    await a.context.close();
  }
});

test("at 390 wide, a legend click moves focus to that group's collapse button", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    await a.page.setViewportSize({ width: 390, height: 844 });
    await openPerf(a.page, perfList());
    // Below 640px the strip shows symbols and counts; each keeps its state's name.
    const canceled = legend(a.page).getByRole("button", { name: /^Canceled, \d+$/ });
    await canceled.click();
    await expect(a.page.getByRole("button", { name: "Collapse Canceled" })).toBeFocused();
    await canceled.click();
    await expect(a.page.getByRole("button", { name: "Collapse Canceled" })).toBeFocused();
    await expect(a.page.getByRole("button", { name: "Collapse Canceled" })).toBeInViewport();
  } finally {
    await a.context.close();
  }
});

test("the urgent priority mark renders with its cut-out", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    await openPerf(a.page, perfList());
    const urgent = a.page.getByRole("button", { name: "Priority: Urgent" }).first().locator("svg");
    await expect(urgent).toBeVisible();
    // Drawn as the page draws it (its mask resolved by id), the exclamation mark is transparent and the
    // square around it is solid.
    const alpha = await urgent.evaluate(async (svg) => {
      const rect = svg.querySelector("rect[mask]");
      const id = rect?.getAttribute("mask")?.match(/url\(#(.+)\)/)?.[1];
      if (!id || document.getElementById(id) === null) return { resolved: false, cut: -1, solid: -1 };
      const copy = svg.cloneNode(true) as SVGSVGElement;
      copy.setAttribute("width", "64");
      copy.setAttribute("height", "64");
      copy.setAttribute("color", getComputedStyle(svg).color);
      const img = new Image();
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(copy))}`;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 64;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      const at = (x: number, y: number) => ctx.getImageData(x, y, 1, 1).data[3]!;
      // The bar of the "!" runs from y 4.8 to 8.8 at x 8 (of 16); the square from 2 to 14.
      return { resolved: true, cut: at(32, 26), solid: at(14, 14) };
    });
    expect(alpha.resolved).toBe(true);
    expect(alpha.cut).toBeLessThan(40);
    expect(alpha.solid).toBeGreaterThan(200);
  } finally {
    await a.context.close();
  }
});

test('an offline reload shows the skeleton, not "Workspace not found"', async ({ team }) => {
  const page = team.a.page;
  await openLive(page, team.issuesUrl);
  // The cached /api/me answer predates this workspace (it was joined in another browser), and the
  // server cannot be reached.
  await page.evaluate(() => {
    const raw = localStorage.getItem("filigree:session")!;
    const cache = JSON.parse(raw) as { me: { workspaces: unknown[] } };
    cache.me.workspaces = [];
    localStorage.setItem("filigree:session", JSON.stringify(cache));
  });
  await page.route("**/api/me", (route) => route.abort("internetdisconnected"));
  await page.reload();
  await expect(page.locator("[aria-busy=true]")).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(page.getByText("Workspace not found")).toHaveCount(0);
  await expect(page.locator("[aria-busy=true]")).toBeVisible();

  // Back online: /api/me is asked at once (no wait for the backoff), and the workspace opens.
  await page.unroute("**/api/me");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(page.getByRole("heading", { level: 1, name: "Website" }).or(page.getByRole("heading", { level: 1, name: "All issues" }))).toBeVisible({
    timeout: 5000,
  });
});
