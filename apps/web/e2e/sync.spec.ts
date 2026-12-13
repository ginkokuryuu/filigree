// Gate 1: two browsers on one workspace stay in sync, through edits, dropped connections and a new
// project membership (Task 1.12).
import { randomUUID } from "node:crypto";
import {
  createIssue,
  devCall,
  dropSocket,
  expect,
  expectReconnected,
  issueRow,
  issueTitle,
  openLive,
  recordStatus,
  renameOpenIssue,
  restoreSocket,
  routeSockets,
  syncStatus,
  test,
} from "./fixtures";

test("two browsers see each other's edits", async ({ team }) => {
  const { a, b } = team;
  await Promise.all([openLive(a.page, team.issuesUrl), openLive(b.page, team.issuesUrl)]);

  await createIssue(a.page, "Fix login");
  await expect(issueRow(b.page, "Fix login")).toBeVisible({ timeout: 1000 });

  await issueRow(b.page, "Fix login").click();
  await expect(issueTitle(b.page)).toHaveText("Fix login");
  await renameOpenIssue(b.page, "Fix login on Safari");
  await expect(issueRow(a.page, "Fix login on Safari")).toBeVisible({ timeout: 1000 });
});

test("dropped connection catches up", async ({ team }) => {
  const { a, b } = team;
  await routeSockets(b);
  await Promise.all([openLive(a.page, team.issuesUrl), openLive(b.page, team.issuesUrl)]);
  const titles = ["Catch-up one", "Catch-up two", "Catch-up three"];
  for (const title of titles) await createIssue(a.page, title);
  for (const title of titles) await expect(issueRow(b.page, title)).toBeVisible();

  await recordStatus(b.page);
  await dropSocket(b);
  for (const title of titles) {
    await issueRow(a.page, title).click();
    await renameOpenIssue(a.page, `${title}, edited`);
    await expect(issueTitle(a.page)).toHaveText(`${title}, edited`);
    await a.page.goBack();
  }
  // Still offline: none of A's edits has arrived.
  await expect(syncStatus(b.page)).toHaveAttribute("data-status", "offline");
  for (const title of titles) await expect(issueRow(b.page, title)).toBeVisible();

  restoreSocket(b);
  for (const title of titles) await expect(issueRow(b.page, `${title}, edited`)).toBeVisible({ timeout: 3000 });
  await expectReconnected(b.page);
});

test("edit made offline is sent once on reconnect", async ({ team, request }) => {
  const { a, b } = team;
  await routeSockets(b);
  await Promise.all([openLive(a.page, team.issuesUrl), openLive(b.page, team.issuesUrl)]);
  // A fresh issue, so no other edit of it shows up in the log.
  const title = `Offline target ${randomUUID().slice(0, 6)}`;
  await createIssue(a.page, title);
  const row = issueRow(b.page, title);
  await expect(row).toBeVisible();
  const issueId = await row.getAttribute("data-issue-id");
  expect(issueId).toBeTruthy();
  await row.click();
  await expect(issueTitle(b.page)).toHaveText(title);

  await recordStatus(b.page);
  await dropSocket(b);
  await renameOpenIssue(b.page, `${title}, edited offline`);
  await expect(issueTitle(b.page)).toHaveText(`${title}, edited offline`);
  await expect(syncStatus(b.page)).toContainText("1 issue with unsent changes");

  restoreSocket(b);
  await expectReconnected(b.page);
  await expect(issueRow(a.page, `${title}, edited offline`)).toBeVisible({ timeout: 3000 });

  type Log = { changes: { txId: string; action: string }[] };
  const updates = async () =>
    (
      await devCall<Log>(request, "GET", `sync-log?workspaceId=${team.workspaceId}&entityId=${issueId}`)
    ).changes.filter((c) => c.action === "update");
  await expect.poll(async () => (await updates()).length).toBe(1);
  // Give a duplicate send time to land, then check again.
  await b.page.waitForTimeout(1500);
  expect(await updates()).toHaveLength(1);
});

test("browser offline shows Offline", async ({ team }) => {
  const { a, b } = team;
  await Promise.all([openLive(a.page, team.issuesUrl), openLive(b.page, team.issuesUrl)]);
  const title = `Browser offline ${randomUUID().slice(0, 6)}`;
  await createIssue(a.page, title);
  await expect(issueRow(b.page, title)).toBeVisible();
  await issueRow(b.page, title).click();
  await expect(issueTitle(b.page)).toHaveText(title);

  await recordStatus(b.page);
  // The socket itself stays open in Chromium; the app reacts to the `offline` event.
  await b.context.setOffline(true);
  await expect(syncStatus(b.page)).toHaveAttribute("data-status", "offline", { timeout: 2000 });
  await renameOpenIssue(b.page, `${title}, edited offline`);
  await expect(issueTitle(b.page)).toHaveText(`${title}, edited offline`);

  await b.context.setOffline(false);
  await expectReconnected(b.page);
  await expect(issueRow(a.page, `${title}, edited offline`)).toBeVisible({ timeout: 3000 });
});

test("added to a private project, B sees its existing issues without reload", async ({ team, request }) => {
  const { b } = team;
  const projectId = randomUUID();
  const states = ["Backlog", "Todo", "In Progress", "Done", "Canceled"].map((name, position) => ({
    id: randomUUID(),
    project_id: projectId,
    name,
    category: ["backlog", "unstarted", "started", "completed", "canceled"][position],
    position,
  }));
  const now = Date.now();
  const issues = [1, 2, 3].map((n) => ({
    id: randomUUID(),
    project_id: projectId,
    number: n,
    title: `Private issue ${n}`,
    description: "",
    state_id: states[1]!.id,
    assignee_id: null,
    creator_id: team.a.userId,
    created_at: now - n * 60_000,
    updated_at: now - n * 60_000,
  }));
  const seed = (table: string, rows: unknown[]) =>
    devCall(request, "POST", "seed/rows", { workspaceId: team.workspaceId, table, rows });
  await seed("projects", [
    { id: projectId, key: "PRIV", name: "Private", visibility: "private", issue_counter: 3, created_at: now, archived_at: null },
  ]);
  await seed("workflow_states", states);
  await seed("issues", issues);

  await openLive(b.page, team.issuesUrl);
  // A loaded page that cannot see the project yet.
  await expect(b.page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: /Website/ })).toBeVisible();
  for (const issue of issues) await expect(issueRow(b.page, issue.title)).toHaveCount(0);

  let reloaded = false;
  b.page.on("load", () => (reloaded = true));
  await devCall(request, "POST", "member", {
    workspaceId: team.workspaceId,
    userId: b.userId,
    role: "member",
    projectIds: [projectId],
  });
  for (const issue of issues) await expect(issueRow(b.page, issue.title)).toBeVisible({ timeout: 3000 });
  await expect(b.page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: /Private/ })).toBeVisible();
  expect(reloaded).toBe(false);
});
