// Task 2.2: a second person joins through an invite link created in Settings → Members.
import { createIssue, expect, issueRow, openLive, outsider, test } from "./fixtures";

test("an owner invites a second user who joins and sees the project", async ({ team, browser, request }) => {
  const { a } = team;
  await openLive(a.page, team.issuesUrl);
  await createIssue(a.page, "Welcome the new teammate");

  // The owner makes a link in Settings → Members.
  await a.page.getByRole("link", { name: "Settings" }).click();
  // Settings opens on Profile, the page every member can use.
  await a.page.getByRole("navigation", { name: "Settings" }).getByRole("link", { name: "Members" }).click();
  await expect(a.page.getByRole("heading", { name: "Invite link" })).toBeVisible();
  await a.page.getByRole("button", { name: "Create link" }).click();
  const link = await a.page.getByLabel("New link").inputValue();
  expect(link).toMatch(/\/invite\/[A-Za-z0-9_-]{43}$/);

  const c = await outsider(browser, request);
  try {
    // Opening the link joins nothing by itself.
    await c.page.goto(link);
    await expect(c.page.getByRole("heading", { name: /^Join / })).toBeVisible();
    await expect(c.page.getByText(/invited you to join as a member/)).toBeVisible();
    await c.page.getByRole("button", { name: "Join workspace" }).click();

    await expect(c.page).toHaveURL(new RegExp(`/w/${team.slug}/issues`));
    await expect(issueRow(c.page, "Welcome the new teammate")).toBeVisible({ timeout: 15_000 });

    // The owner's member list shows them, live.
    await expect(a.page.getByText(c.userId, { exact: true })).toBeVisible({ timeout: 5_000 });

    // Removing them offers to revoke the open links, on by default, so the link cannot readmit them.
    await expect(a.page.getByRole("list", { name: "Open links" }).getByRole("listitem")).toHaveCount(1);
    await a.page.getByRole("button", { name: `Remove ${c.userId}` }).click();
    const dialog = a.page.getByRole("dialog", { name: "Remove member" });
    await expect(dialog.getByRole("checkbox", { name: "Also revoke open invite links" })).toBeChecked();
    await dialog.getByRole("button", { name: "Remove member" }).click();
    await expect(a.page.getByText(/^No open links\./)).toBeVisible();
    await c.page.goto(link);
    await expect(c.page.getByText("This invite was withdrawn")).toBeVisible();
  } finally {
    await c.context.close();
  }
});
