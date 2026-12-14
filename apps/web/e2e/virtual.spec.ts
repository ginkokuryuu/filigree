// Task 2.5, on the `perf` seed (10,000 issues in one project): the virtualized list, the bulk bar, the
// label picker and My issues.
import type { Page } from "@playwright/test";
import { expect, headerCount, issuesText, openPerf, PERF_TIMEOUT_MS, perfSeed, personAs, test, uid } from "./fixtures";

test.describe.configure({ timeout: PERF_TIMEOUT_MS });

const listUrl = () => {
  const seed = perfSeed();
  return `/w/${seed.slug}/issues?project=${seed.projectKey}`;
};

/** The list's rows in the DOM. */
const rows = (page: Page) => page.locator("[data-issue-id]");

test("10,000-row list renders fewer than 100 row elements", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    await openPerf(a.page, listUrl());
    // The header counts every issue; the DOM holds only the rows in view and the overscan.
    await expect(headerCount(a.page)).toHaveText(issuesText(seed.issues));
    await expect(rows(a.page).first()).toBeVisible();
    const rendered = await rows(a.page).count();
    expect(rendered).toBeGreaterThan(10);
    expect(rendered).toBeLessThan(100);
  } finally {
    await a.context.close();
  }
});

test("scrolling to the end shows the last issue", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    await openPerf(a.page, listUrl());
    const list = a.page.getByRole("region", { name: /^Issues in / });
    await expect(rows(a.page).first()).toBeVisible();
    // Every issue and one band per non-empty state group. The States nav disables an entry exactly when it
    // holds no issues (and is not filtered on), so the enabled entries are the bands. The last item is the 10,000th issue.
    const bands = await a.page.getByRole("navigation", { name: "States" }).getByRole("button", { disabled: false }).count();
    expect(bands, "the States nav should list at least one non-empty state").toBeGreaterThan(0);
    const lastIndex = seed.issues + bands - 1;
    await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
    const last = a.page.locator(`[data-index="${lastIndex}"]`);
    await expect(last.locator("[data-issue-id]")).toBeVisible();
    await expect(last.getByRole("link")).toBeInViewport();
    expect(await a.page.locator(`[data-index="${lastIndex + 1}"]`).count()).toBe(0);
    expect(await rows(a.page).count()).toBeLessThan(100);
    // The list holds list items only (axe aria-required-children): bands and rows, counted together.
    const children = await list.getByRole("list").evaluate((el) =>
      [...el.children].map((c) => ({ role: c.getAttribute("role"), setsize: c.getAttribute("aria-setsize"), posinset: c.getAttribute("aria-posinset"), index: c.getAttribute("data-index") })),
    );
    expect(children.length).toBeGreaterThan(0);
    for (const c of children) {
      expect(c).toEqual({ role: "listitem", setsize: String(seed.issues + bands), posinset: String(Number(c.index) + 1), index: c.index });
    }
  } finally {
    await a.context.close();
  }
});

test("bulk set priority on 3 selected issues sends one transaction", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    const sent: { t: string; tx?: { ops: unknown[] } }[] = [];
    a.page.on("websocket", (ws) =>
      ws.on("framesent", (frame) => {
        if (typeof frame.payload === "string" && frame.payload.startsWith("{")) sent.push(JSON.parse(frame.payload));
      }),
    );
    await openPerf(a.page, listUrl());
    const picked: string[] = [];
    const keys: string[] = [];
    for (let i = 0; i < 3; i++) {
      const row = rows(a.page).nth(i);
      picked.push((await row.getAttribute("data-issue-id"))!);
      keys.push((await row.getByRole("link").getAttribute("aria-label"))!.split(" ")[0]!);
      await row.getByRole("checkbox").click();
    }
    const bar = a.page.getByRole("toolbar", { name: "3 selected" });
    await expect(bar).toBeVisible();

    const before = sent.filter((m) => m.t === "tx").length;
    await bar.getByRole("button", { name: "Set priority" }).click();
    await a.page.getByRole("menuitemradio", { name: "Low" }).click();

    await expect.poll(() => sent.filter((m) => m.t === "tx").length).toBe(before + 1);
    const tx = sent.filter((m) => m.t === "tx").at(-1)!;
    expect(tx.tx!.ops).toEqual(picked.map((issueId) => ({ kind: "issue.update", issueId, patch: { priority: 4 } })));
    // Still one, once the server has answered.
    await a.page.waitForTimeout(500);
    expect(sent.filter((m) => m.t === "tx")).toHaveLength(before + 1);
    // Each now shows Low (sorted by priority, they left the top of the list: find each by its key).
    for (const [i, key] of keys.entries()) {
      await a.page.getByRole("searchbox", { name: "Filter issues" }).fill(key);
      await expect(a.page.locator(`[data-issue-id="${picked[i]}"]`).getByRole("button", { name: "Priority: Low" })).toBeVisible();
    }
  } finally {
    await a.context.close();
  }
});

test("the bulk bar offers no delete", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    await openPerf(a.page, listUrl());
    await rows(a.page).nth(0).getByRole("checkbox").click();
    await rows(a.page).nth(1).getByRole("checkbox").click();
    const bar = a.page.getByRole("toolbar", { name: "2 selected" });
    await expect(bar).toBeVisible();
    await expect(bar.getByRole("button")).toHaveText(["Status", "Priority", "Assignee", "Labels", ""]);
    await expect(bar.getByText(/delete|trash/i)).toHaveCount(0);
    await expect(bar.getByRole("button", { name: /delete|trash|remove/i })).toHaveCount(0);
    await bar.getByRole("button", { name: "Clear selection" }).click();
    await expect(bar).toBeHidden();
  } finally {
    await a.context.close();
  }
});

test("a label created from the picker is applied and appears in a second browser", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  const b = await personAs(browser, request, seed.memberUserId);
  try {
    await openPerf(a.page, listUrl());
    const row = rows(a.page).first();
    const issueId = (await row.getAttribute("data-issue-id"))!;
    const key = (await row.getByRole("link").getAttribute("aria-label"))!.split(" ")[0]!;
    const name = `Regression ${uid("l").slice(-6)}`;

    await row.hover();
    await row.getByRole("button", { name: /^(Add labels|Labels)$/ }).click();
    const box = a.page.getByRole("combobox", { name: "Labels" });
    await box.fill(name);
    await expect(a.page.getByRole("option", { name: `Create label "${name}"` })).toBeVisible();
    await box.press("Enter");
    await a.page.keyboard.press("Escape");
    await expect(a.page.locator(`[data-issue-id="${issueId}"]`).getByText(name)).toBeVisible();

    // B finds the issue by its key and sees the new label on it.
    await openPerf(b.page, listUrl());
    await b.page.getByRole("searchbox", { name: "Filter issues" }).fill(key);
    await expect(b.page.locator(`[data-issue-id="${issueId}"]`).getByText(name)).toBeVisible({ timeout: 15_000 });
    await expect(b.page.getByRole("link", { name: "Labels", exact: true })).toHaveCount(0);
  } finally {
    await Promise.all([a.context.close(), b.context.close()]);
  }
});

test("My issues lists only issues assigned to me", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    await openPerf(a.page, `/w/${seed.slug}/issues?project=${seed.projectKey}`);
    await a.page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: "My issues" }).click();
    await expect(a.page.getByRole("heading", { level: 1, name: "My issues" })).toBeVisible();
    await expect(a.page.getByRole("link", { name: "My issues" })).toHaveAttribute("aria-current", "page");
    await expect(headerCount(a.page)).toBeVisible();
    const count = parseInt(await headerCount(a.page).innerText(), 10);
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(seed.issues);
    // Every row shown is assigned to the same person: the signed-in owner.
    await expect(rows(a.page).first()).toBeVisible();
    const assignees = await rows(a.page)
      .getByRole("button", { name: /^Assignee: / })
      .evaluateAll((els) => [...new Set(els.map((e) => e.getAttribute("aria-label")))]);
    expect(assignees).toHaveLength(1);
    expect(assignees[0]).not.toBe("Assignee: unassigned");
  } finally {
    await a.context.close();
  }
});

test("keyboard focus on a selected row shows the focus ring", async ({ browser, request }) => {
  const seed = perfSeed();
  const a = await personAs(browser, request, seed.ownerUserId);
  try {
    await openPerf(a.page, listUrl());
    const row = rows(a.page).nth(4);
    const ring = () => row.evaluate((el) => {
      const s = getComputedStyle(el);
      return { style: s.outlineStyle, width: s.outlineWidth };
    });
    await row.getByRole("checkbox").click();
    await expect(row).toHaveAttribute("data-selected", "true");
    expect((await ring()).style).toBe("none"); // selected: the tint, no ring
    // Tab from the checkbox: priority, status, then the row's link.
    for (let i = 0; i < 3; i++) await a.page.keyboard.press("Tab");
    await expect(row.getByRole("link")).toBeFocused();
    expect(await ring()).toEqual({ style: "solid", width: "2px" });
  } finally {
    await a.context.close();
  }
});
