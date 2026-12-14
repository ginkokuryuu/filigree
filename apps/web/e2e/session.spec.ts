// Local data and the session (Task 1.12 review): the sign-in page leaves no local database behind,
// and a cached user renders from the local store but never syncs until the server confirms them.
import { createIssue, expect, issueRow, openLive, syncStatus, test } from "./fixtures";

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
