// Task 3.8: soft delete, the Trash and restore. A deleted issue leaves the lists at once (here and in a second
// browser), opens read-only under "In Trash · Restore", and the Trash, read from the local store, opens with no
// request between the click and the page (as every page change, Task 2.8).
import type { Page, Request } from "@playwright/test";
import { createIssue, expect, issueRow, issueTitle, openLive, test } from "./fixtures";

const nav = (page: Page) => page.getByRole("navigation", { name: "Workspace" });

/** Non-WebSocket requests the page makes while `on` (the perf spec's rule, Task 2.8). */
function requestLog(page: Page) {
  const log = { on: false, requests: [] as string[] };
  page.on("request", (r: Request) => {
    if (log.on && r.resourceType() !== "websocket") log.requests.push(`${r.method()} ${r.url()}`);
  });
  return log;
}

/** Creates an issue, opens its page and waits for the server's key (delete waits for it). Returns the key. */
async function openNewIssue(page: Page, title: string): Promise<string> {
  await createIssue(page, title);
  await issueRow(page, title).click();
  await expect(issueTitle(page)).toHaveText(title);
  const key = page.getByRole("navigation", { name: "Breadcrumb" }).locator("[aria-current=page]");
  await expect(key).toHaveText(/^WEB-\d+$/);
  return (await key.textContent())!;
}

test("Trash opens with no network request and lists the deleted issue", async ({ team }) => {
  const { a, b } = team;
  await Promise.all([openLive(a.page, team.issuesUrl), openLive(b.page, team.issuesUrl)]);
  const key = await openNewIssue(a.page, "Retire the old login flow");
  await expect(issueRow(b.page, "Retire the old login flow")).toBeVisible();

  // Delete from the issue page: sent at once, with Undo in the toast; the page turns read-only under the banner.
  await a.page.getByRole("button", { name: "Move to Trash" }).click();
  await expect(a.page.getByText(`Moved ${key} to Trash`)).toBeVisible();
  const banner = a.page.getByRole("main").getByRole("status").filter({ hasText: "In Trash" });
  await expect(banner).toContainText(`Deleted by ${a.userId}`);
  await expect(a.page.getByRole("button", { name: "Move to Trash" })).toHaveCount(0);
  await expect(issueTitle(a.page).getByRole("button")).toHaveCount(0); // the title is no longer editable
  await expect(a.page.getByRole("combobox", { name: "Comment", exact: true })).toHaveCount(0);
  // The other browser's list loses it without a reload.
  await expect(issueRow(b.page, "Retire the old login flow")).toHaveCount(0);

  // The Trash: no request from the click to the page with its row.
  await nav(a.page).getByRole("link", { name: "All issues" }).click();
  await expect(issueRow(a.page, "Retire the old login flow")).toHaveCount(0);
  const log = requestLog(a.page);
  log.on = true;
  await nav(a.page).getByRole("link", { name: "Trash" }).click();
  const row = a.page.getByRole("list", { name: "Deleted issues" }).getByRole("link", { name: new RegExp(`^${key} Retire the old login flow, deleted by ${a.userId}`) });
  await expect(row).toBeVisible();
  log.on = false;
  expect(log.requests).toEqual([]);
  await expect(a.page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Trash");

  // Restore from the Trash: the row leaves, the empty state says what the Trash is, the issue is back with its key.
  await a.page.getByRole("button", { name: `Restore ${key}` }).click();
  await expect(row).toHaveCount(0);
  await expect(a.page.getByText(/^The Trash is empty\./)).toBeVisible();
  await nav(a.page).getByRole("link", { name: "All issues" }).click();
  await expect(issueRow(a.page, "Retire the old login flow")).toHaveAccessibleName(`${key} Retire the old login flow`);
  await expect(issueRow(b.page, "Retire the old login flow")).toHaveAccessibleName(`${key} Retire the old login flow`);
});

test("Undo in the delete toast restores the issue, and the palette goes to the Trash", async ({ team }) => {
  const { a } = team;
  await openLive(a.page, team.issuesUrl);
  const key = await openNewIssue(a.page, "Draft the changelog");
  await a.page.getByRole("button", { name: "Move to Trash" }).click();
  await expect(a.page.getByRole("main").getByRole("status").filter({ hasText: "In Trash" })).toBeVisible();
  await a.page.getByRole("button", { name: "Undo" }).click();
  await expect(a.page.getByRole("main").getByRole("status").filter({ hasText: "In Trash" })).toHaveCount(0);
  await expect(a.page.getByRole("button", { name: "Move to Trash" })).toBeVisible();

  // Archive from the overflow menu: the issue leaves the list, and Unarchive brings it back.
  await a.page.getByRole("button", { name: "Issue actions" }).click();
  await a.page.getByRole("menuitem", { name: "Archive" }).click();
  await expect(a.page.getByRole("main").getByRole("status").filter({ hasText: "Archived" })).toBeVisible();
  await nav(a.page).getByRole("link", { name: "All issues" }).click();
  await expect(issueRow(a.page, "Draft the changelog")).toHaveCount(0);
  await a.page.goto(`/w/${team.slug}/issue/${key}`);
  await a.page.getByRole("main").getByRole("status").filter({ hasText: "Archived" }).getByRole("button", { name: "Unarchive" }).click();
  await nav(a.page).getByRole("link", { name: "All issues" }).click();
  await expect(issueRow(a.page, "Draft the changelog")).toBeVisible();

  // "Go to Trash" in the palette.
  await a.page.keyboard.press("Control+k");
  await expect(a.page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
  await a.page.keyboard.type("trash");
  await expect(a.page.getByRole("option", { name: "Trash" })).toBeVisible();
  await a.page.keyboard.press("Enter");
  await expect(a.page).toHaveURL(new RegExp(`/w/${team.slug}/trash$`));
  await expect(a.page.getByText(/^The Trash is empty\./)).toBeVisible();
});
