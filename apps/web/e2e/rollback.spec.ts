// A transaction the server rejects is rolled back on the client, with a toast (Task 1.12). Viewers get no
// edit controls (Task 2.6), so the reject comes the realistic way: a member edits while offline and is made
// a viewer before the edit reaches the server.
import {
  createIssue,
  devCall,
  dropSocket,
  expect,
  issueIdOf,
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
  const { a, b } = team;
  await routeSockets(b);
  await Promise.all([openLive(a.page, team.issuesUrl), openLive(b.page, team.issuesUrl)]);
  await createIssue(a.page, "Viewer cannot rename this");
  const row = issueRow(b.page, "Viewer cannot rename this");
  await expect(row).toBeVisible();
  const issueId = await issueIdOf(row);
  expect(issueId).toBeTruthy();
  await row.click();
  await expect(issueTitle(b.page)).toHaveText("Viewer cannot rename this");

  // Offline, so the optimistic change stays on screen until the server answers; meanwhile the owner makes
  // B a viewer, so the server refuses it.
  await dropSocket(b);
  await renameOpenIssue(b.page, "Renamed by a viewer");
  await expect(issueTitle(b.page)).toHaveText("Renamed by a viewer");
  await expect(syncStatus(b.page)).toContainText("1 issue with unsent changes");
  await devCall(request, "POST", "member", { workspaceId: team.workspaceId, userId: b.userId, role: "viewer" });

  restoreSocket(b);
  await expect(b.page.getByText("You don't have permission")).toBeVisible({ timeout: 15_000 });
  await expect(issueTitle(b.page)).toHaveText("Viewer cannot rename this");
  await expect(syncStatus(b.page)).toHaveAttribute("data-status", "live");
  await expect(syncStatus(b.page)).not.toContainText("unsent");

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
