// A transaction the server rejects is rolled back on the client, with a toast (Task 1.12). Phase 1
// does not hide the edit controls from viewers: the reject and the rollback are what they see.
import { createIssue, expect, issueRow, issueTitle, openLive, renameOpenIssue, test } from "./fixtures";

test("rejected transaction rolls back the local change", async ({ team }) => {
  const { a, viewer } = team;
  await Promise.all([openLive(a.page, team.issuesUrl), openLive(viewer.page, team.issuesUrl)]);
  await createIssue(a.page, "Viewer cannot rename this");
  const row = issueRow(viewer.page, "Viewer cannot rename this");
  await expect(row).toBeVisible();
  await row.click();
  await expect(issueTitle(viewer.page)).toHaveText("Viewer cannot rename this");

  await renameOpenIssue(viewer.page, "Renamed by a viewer");
  await expect(viewer.page.getByText("You don't have permission")).toBeVisible();
  await expect(issueTitle(viewer.page)).toHaveText("Viewer cannot rename this");
  // A never saw the change.
  await expect(issueRow(a.page, "Viewer cannot rename this")).toBeVisible();
  await expect(issueRow(a.page, "Renamed by a viewer")).toHaveCount(0);
});
