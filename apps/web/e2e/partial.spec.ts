// Task 4.1: partial sync end-to-end — archiving removes the issue from another client's live list/store,
// opening an archived issue by key loads its history on demand, and unarchiving brings it back.
import { createIssue, expect, issueRow, issueTitle, openLive, test } from "./fixtures";

test("archiving removes an issue from another client's list, and opening it by key loads its history on demand", async ({ team }) => {
  const { a, b } = team;
  await Promise.all([openLive(a.page, team.issuesUrl), openLive(b.page, team.issuesUrl)]);

  await createIssue(a.page, "Archive me");
  await expect(issueRow(b.page, "Archive me")).toBeVisible();
  await issueRow(a.page, "Archive me").click();
  await expect(issueTitle(a.page)).toHaveText("Archive me");
  const key = (await a.page.getByRole("navigation", { name: "Breadcrumb" }).locator("[aria-current=page]").textContent())!;
  expect(key).toMatch(/^WEB-\d+$/);

  await a.page.getByRole("combobox", { name: "Comment", exact: true }).fill("Old comment on archived issue");
  await a.page.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(a.page.getByText("Old comment on archived issue")).toBeVisible();

  // Archive from the overflow menu: B's list drops it immediately; A sees the Archived banner.
  await a.page.getByRole("button", { name: "Issue actions" }).click();
  await a.page.getByRole("menuitem", { name: "Archive" }).click();
  await expect(a.page.getByRole("main").getByRole("status").filter({ hasText: "Archived" })).toBeVisible();
  await expect(issueRow(b.page, "Archive me")).toHaveCount(0);

  // Opening the archived issue by key in B (which evicted it) loads it and its comment on demand via `/history`.
  await b.page.goto(`/w/${team.slug}/issue/${key}`);
  await expect(issueTitle(b.page)).toHaveText("Archive me");
  await expect(b.page.getByRole("main").getByRole("status").filter({ hasText: "Archived" })).toBeVisible();
  await expect(b.page.getByText("Old comment on archived issue")).toBeVisible();

  // Unarchiving brings it back to A's live list.
  await b.page.getByRole("main").getByRole("status").filter({ hasText: "Archived" }).getByRole("button", { name: "Unarchive" }).click();
  await a.page.goto(team.issuesUrl);
  await expect(issueRow(a.page, "Archive me")).toBeVisible();
});
