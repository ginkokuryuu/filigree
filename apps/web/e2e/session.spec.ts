// Local data and the session (Task 1.12 review): the sign-in page leaves no local database behind,
// and a cached user renders from the local store but never syncs until the server confirms them.
import { createIssue, expect, issueRow, issueTitle, openLive, renameOpenIssue, syncStatus, test } from "./fixtures";

const filigreeDatabases = (page: import("@playwright/test").Page) =>
  page.evaluate(async () =>
    (await indexedDB.databases()).map((d) => d.name).filter((n) => n?.startsWith("filigree:")),
  );

test("opening the sign-in page deletes every local database", async ({ team }) => {
  const { a } = team;
  await openLive(a.page, team.issuesUrl);
  expect(await filigreeDatabases(a.page)).toHaveLength(1);

  await a.page.goto("/sign-in");
  // A is still signed in, so the page goes on to the workspace list, with the local data gone.
  await expect(a.page).toHaveURL(/\/$/);
  await expect(a.page.getByRole("heading", { name: "Your workspaces" })).toBeVisible();
  expect(await filigreeDatabases(a.page)).toEqual([]);
  expect(await a.page.evaluate(() => localStorage.getItem("filigree:session"))).not.toBeNull();
});

test("a cached user renders at once but syncs only after /api/me confirms them", async ({ team }) => {
  const { a } = team;
  await openLive(a.page, team.issuesUrl);
  await createIssue(a.page, "Rendered before confirmation");
  // The store writes rows on a 200 ms debounce (SAVE_DEBOUNCE_MS): let that write land first.
  await a.page.waitForTimeout(500);

  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  await a.page.route("**/api/me", async (route) => {
    await held;
    await route.continue().catch(() => undefined);
  });
  let socketsOpened = 0;
  a.page.on("websocket", () => socketsOpened++);
  await a.page.reload();

  await expect(issueRow(a.page, "Rendered before confirmation")).toBeVisible();
  await a.page.waitForTimeout(1000);
  expect(socketsOpened).toBe(0);
  // Waiting for the first connection reads "Connecting", never "Offline" (final review 2026-12-14).
  await expect(syncStatus(a.page)).toHaveAttribute("data-status", "connecting");
  await expect(syncStatus(a.page)).toContainText("Connecting");
  await expect(syncStatus(a.page)).not.toContainText("Offline");

  release();
  await expect(syncStatus(a.page)).toHaveAttribute("data-status", "live", { timeout: 15_000 });
  expect(socketsOpened).toBe(1);
  await a.page.unroute("**/api/me");
});

test("opening Filigree with no network says Offline, with the unsent count and the Inbox's sentence, then goes live", async ({ team }) => {
  const { a } = team;
  await openLive(a.page, team.issuesUrl);
  await createIssue(a.page, "Opened offline");
  await a.page.waitForTimeout(500);

  // The page loads, but /api/me gets no answer at all: the network is down.
  await a.page.route("**/api/me", (route) => route.abort("internetdisconnected"));
  await a.page.reload();
  await expect(issueRow(a.page, "Opened offline")).toBeVisible();
  await expect(syncStatus(a.page)).toHaveAttribute("data-status", "offline");
  await expect(syncStatus(a.page)).toContainText("Offline");

  // A change made now waits in the outbox, and the status counts it.
  await issueRow(a.page, "Opened offline").click();
  await expect(issueTitle(a.page)).toHaveText("Opened offline");
  await renameOpenIssue(a.page, "Opened offline, edited");
  await expect(syncStatus(a.page)).toContainText("1 issue with unsent changes");

  // The empty Inbox says it is offline instead of loading forever.
  await a.page.getByRole("link", { name: "Inbox" }).click();
  await expect(a.page.getByText("You're offline. Your notifications load when Filigree reconnects.")).toBeVisible();

  // The network is back: Connecting, then Live, and the change goes out.
  await a.page.unroute("**/api/me");
  await a.page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(syncStatus(a.page)).toHaveAttribute("data-status", "live", { timeout: 15_000 });
  await expect(syncStatus(a.page)).not.toContainText("unsent");
});
