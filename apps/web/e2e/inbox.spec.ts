// Task 2.4: in-app notifications. A assigns B; B's Inbox row counts it from the socket's push, and E marks
// it read from the Inbox.
import { createIssue, expect, issueRow, issueTitle, openLive, test } from "./fixtures";

test("after A assigns B, B's Inbox row shows 1 unread, and E marks it read", async ({ team }) => {
  const { a, b } = team;
  await Promise.all([openLive(a.page, team.issuesUrl), openLive(b.page, team.issuesUrl)]);
  const inboxRow = b.page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: /^Inbox/ });
  await expect(inboxRow).toHaveAccessibleName("Inbox");

  // A creates an issue and assigns it to B on its page.
  await createIssue(a.page, "Review the release notes");
  await issueRow(a.page, "Review the release notes").click();
  await expect(issueTitle(a.page)).toHaveText("Review the release notes");
  await a.page.getByRole("button", { name: "Assignee: unassigned" }).click();
  await a.page.getByRole("menuitemradio", { name: b.userId }).click();
  await expect(a.page.getByRole("button", { name: `Assignee: ${b.userId}` })).toBeVisible();

  // B sees it without reloading: the push carries the row.
  await expect(inboxRow).toHaveAccessibleName("Inbox, 1 unread", { timeout: 5_000 });
  await expect(b.page.getByTestId("inbox-unread")).toHaveText("1");
  // A, the actor, is not notified.
  await expect(a.page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: /^Inbox/ })).toHaveAccessibleName("Inbox");

  await inboxRow.click();
  await expect(b.page).toHaveURL(new RegExp(`/w/${team.slug}/inbox`));
  const notification = b.page.getByRole("listitem").getByRole("link", { name: /^Unread\. .* assigned you: WEB-\d+ Review the release notes/ });
  await expect(notification).toBeVisible();

  // J focuses the first row, E marks it read.
  await b.page.keyboard.press("j");
  await expect(notification).toBeFocused();
  await b.page.keyboard.press("e");
  await expect(b.page.getByRole("listitem").getByRole("link", { name: /assigned you: WEB-\d+ Review the release notes/ })).toHaveAccessibleName(
    /^(?!Unread)/,
  );
  await expect(inboxRow).toHaveAccessibleName("Inbox");
  await expect(b.page.getByTestId("inbox-unread")).toHaveCount(0);

  // The read sticks: after a reload the first page says so.
  await b.page.reload();
  await expect(b.page.getByRole("listitem").getByRole("link", { name: /assigned you: WEB-\d+ Review the release notes/ })).toBeVisible({
    timeout: 15_000,
  });
  await expect(b.page.getByRole("listitem").getByRole("link", { name: /^Unread\./ })).toHaveCount(0);
  await expect(inboxRow).toHaveAccessibleName("Inbox");
});
