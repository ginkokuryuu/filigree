// A transaction the server rejects is rolled back on the client, with a toast (Task 1.12). Phase 1
// does not hide the edit controls from viewers: the reject and the rollback are what they see.
import {
  createIssue,
  devCall,
  dropSocket,
  expect,
  issueRow,
  issueTitle,
  openLive,
  renameOpenIssue,
  restoreSocket,
  routeSockets,
  syncStatus,
  test,
} from "./fixtures";

test("rejected transaction rolls back the local change", async ({ team, request }) => {
  const { a, viewer } = team;
  await routeSockets(viewer);
  await Promise.all([openLive(a.page, team.issuesUrl), openLive(viewer.page, team.issuesUrl)]);
  await createIssue(a.page, "Viewer cannot rename this");
  const row = issueRow(viewer.page, "Viewer cannot rename this");
  await expect(row).toBeVisible();
  const issueId = await row.getAttribute("data-issue-id");
  expect(issueId).toBeTruthy();
  await row.click();
  await expect(issueTitle(viewer.page)).toHaveText("Viewer cannot rename this");

  // Offline, so the optimistic change stays on screen until the server answers.
  await dropSocket(viewer);
  await renameOpenIssue(viewer.page, "Renamed by a viewer");
  await expect(issueTitle(viewer.page)).toHaveText("Renamed by a viewer");
  await expect(syncStatus(viewer.page)).toContainText("1 issue with unsent changes");

  restoreSocket(viewer);
  await expect(viewer.page.getByText("You don't have permission")).toBeVisible({ timeout: 15_000 });
  await expect(issueTitle(viewer.page)).toHaveText("Viewer cannot rename this");
  await expect(syncStatus(viewer.page)).toHaveAttribute("data-status", "live");
  await expect(syncStatus(viewer.page)).not.toContainText("unsent");

  // The server never applied it, and A never saw it.
  const log = await devCall<{ changes: { action: string }[] }>(
    request,
    "GET",
    `sync-log?workspaceId=${team.workspaceId}&entityId=${issueId}`,
  );
  expect(log.changes.map((c) => c.action)).toEqual(["insert"]);
  await expect(issueRow(a.page, "Viewer cannot rename this")).toBeVisible();
  await expect(issueRow(a.page, "Renamed by a viewer")).toHaveCount(0);
});
