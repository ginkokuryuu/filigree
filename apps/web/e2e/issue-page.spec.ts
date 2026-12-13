// Task 2.6: the issue page (layout spec §5): title and description edited in place, activity, comments with
// mentions, the properties panel and attachments. The e2e server runs `env.local`, which has R2 on.
import type { Page } from "@playwright/test";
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
  test,
  type Person,
  type Team,
} from "./fixtures";

/** A 1×1 PNG: the server sniffs the type from these bytes. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

/** Opens the issue list for each person, A creates `title`, and each opens its page. Returns the issue's id. */
async function openNewIssue(team: Team, title: string, people: Person[]): Promise<string> {
  await Promise.all(people.map((p) => openLive(p.page, team.issuesUrl)));
  await createIssue(team.a.page, title);
  const id = await issueIdOf(issueRow(team.a.page, title));
  for (const p of people) {
    await issueRow(p.page, title).click();
    await expect(issueTitle(p.page)).toHaveText(title);
    // The key is assigned, so the page's URL is the key's.
    await expect(p.page).toHaveURL(/\/issue\/WEB-\d+$/);
  }
  return id!;
}

const activity = (page: Page) => page.getByRole("region", { name: "Activity" });
const composer = (page: Page) => page.getByRole("textbox", { name: "Comment", exact: true });
const attachments = (page: Page) => page.getByRole("region", { name: "Attachments" });

test("editing the title in place syncs to a second browser", async ({ team }) => {
  const { a, b } = team;
  await openNewIssue(team, "Login button does nothing", [a, b]);
  await renameOpenIssue(a.page, "Login button does nothing in Safari");
  await expect(issueTitle(a.page)).toHaveText("Login button does nothing in Safari");
  await expect(issueTitle(b.page)).toHaveText("Login button does nothing in Safari");
  // The change is in both activity feeds, from the server's change.
  for (const page of [a.page, b.page]) {
    await expect(activity(page)).toContainText(`${a.userId} changed the title from “Login button does nothing” to “Login button does nothing in Safari”`);
  }
});

test("Esc cancels a title edit", async ({ team }) => {
  const { a } = team;
  await openNewIssue(team, "Keep this title", [a]);
  await issueTitle(a.page).getByRole("button").click();
  const input = a.page.getByRole("textbox", { name: "Title" });
  await input.fill("Not this one");
  await input.press("Escape");
  await expect(input).toBeHidden();
  await expect(issueTitle(a.page)).toHaveText("Keep this title");
});

test("Ctrl+Enter posts a comment", async ({ team }) => {
  const { a, b } = team;
  await openNewIssue(team, "Comment on me", [a, b]);
  const box = composer(a.page);
  await box.click();
  // `@` and the start of B's name opens the member picker; Enter inserts the mention.
  await box.pressSequentially(`Looks good, @${b.userId.slice(0, 6)}`);
  const picker = a.page.getByRole("listbox", { name: "Members" });
  await expect(picker.getByRole("option", { name: b.userId })).toBeVisible();
  await picker.getByRole("option", { name: b.userId }).hover();
  await box.press("Enter");
  await expect(picker).toBeHidden();
  await expect(box).toHaveValue(`Looks good, @${b.userId} `);
  await box.pressSequentially("**ship it**");
  await box.press("Control+Enter");
  await expect(box).toHaveValue("");

  for (const page of [a.page, b.page]) {
    const card = activity(page).getByRole("listitem", { name: `Comment by ${a.userId}` });
    await expect(card).toContainText(`Looks good, @${b.userId} ship it`);
    // The mention renders as @Name, the markdown as markdown, and neither as a link.
    await expect(card.locator("[data-mention]")).toHaveText(`@${b.userId}`);
    await expect(card.locator("strong")).toHaveText("ship it");
    await expect(card.getByRole("link")).toHaveCount(0);
  }
  // The token reached the server: B is notified of the mention.
  await expect(b.page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: /^Inbox/ })).toHaveAccessibleName("Inbox, 1 unread", {
    timeout: 5_000,
  });
});

test("field change appears in activity", async ({ team }) => {
  const { a, b } = team;
  await openNewIssue(team, "Prioritise me", [a, b]);
  await a.page.getByRole("button", { name: "Priority: No priority" }).click();
  await a.page.getByRole("menuitemradio", { name: "High" }).click();
  for (const page of [a.page, b.page]) {
    await expect(activity(page)).toContainText(`${a.userId} set the priority to High`);
    await expect(page.getByRole("button", { name: "Priority: High" })).toBeVisible();
  }
  // Activity lists the creation first, then the change.
  await expect(activity(a.page).getByRole("listitem").first()).toContainText(`${a.userId} created the issue`);
});

test("rejected change reverts with a toast", async ({ team }) => {
  const { viewer } = team;
  await routeSockets(viewer);
  await openNewIssue(team, "Viewers only read this", [team.a, viewer]);
  await dropSocket(viewer);
  await viewer.page.getByRole("button", { name: "Add a description…" }).click();
  const field = viewer.page.getByRole("textbox", { name: "Description" });
  await field.fill("A viewer's description");
  await field.press("Control+Enter");
  // Optimistic: shown at once, with the unconfirmed underline.
  const shown = viewer.page.getByRole("article").locator(".markdown");
  await expect(shown).toHaveText("A viewer's description");
  await expect(shown).toHaveClass(/unconfirmed/);

  restoreSocket(viewer);
  await expect(viewer.page.getByText("You don't have permission to change this issue")).toBeVisible({ timeout: 15_000 });
  await expect(viewer.page.getByRole("button", { name: "Add a description…" })).toBeVisible();
  await expect(viewer.page.getByText("A viewer's description")).toHaveCount(0);
});

test("properties panel moves above activity at 800px wide", async ({ team }) => {
  const { a } = team;
  await openNewIssue(team, "Lay me out", [a]);
  const properties = a.page.getByRole("complementary", { name: "Properties" });
  const heading = activity(a.page).getByRole("heading", { name: "Activity" });

  // 1440: the 288px panel beside the text column.
  await a.page.setViewportSize({ width: 1440, height: 900 });
  const beside = (await properties.boundingBox())!;
  const text = (await issueTitle(a.page).boundingBox())!;
  expect(Math.round(beside.width)).toBe(288);
  expect(beside.x).toBeGreaterThan(text.x + text.width);

  // 800: above the activity, below the description, as a two-column grid.
  await a.page.setViewportSize({ width: 800, height: 900 });
  const above = (await properties.boundingBox())!;
  const description = (await a.page.getByRole("button", { name: "Add a description…" }).boundingBox())!;
  const activityTop = (await heading.boundingBox())!.y;
  expect(above.y).toBeGreaterThan(description.y);
  expect(above.y + above.height).toBeLessThanOrEqual(activityTop);
  const status = (await properties.getByText("Status", { exact: true }).boundingBox())!;
  const priority = (await properties.getByText("Priority", { exact: true }).boundingBox())!;
  expect(priority.y).toBe(status.y);
  expect(priority.x).toBeGreaterThan(status.x);
});

test("an agent's comment shows \"(via …)\"", async ({ team, request }) => {
  const { a, b } = team;
  // The project's id, from the first snapshot page A loads.
  const projectId = new Promise<string>((resolve) => {
    a.page.on("response", async (res) => {
      if (!res.url().includes("/snapshot")) return;
      const page = (await res.json().catch(() => null)) as { entities?: { entity: string; rows: { id: string }[] }[] } | null;
      const project = page?.entities?.find((e) => e.entity === "project")?.rows[0];
      if (project) resolve(project.id);
    });
  });
  await openLive(a.page, team.issuesUrl);
  await createIssue(a.page, "Agents write here");
  const issueId = (await issueIdOf(issueRow(a.page, "Agents write here")))!;
  const now = Date.now();
  // Written as Claude Code would through MCP (Phase 3): a's comment, via the agent. Seeded rows are not
  // fanned out, so B, who opens the workspace afterwards, sees it in the snapshot.
  await devCall(request, "POST", "seed/rows", {
    workspaceId: team.workspaceId,
    table: "comments",
    rows: [{ id: `c-${now}`, issue_id: issueId, project_id: await projectId, author_id: a.userId, via: "Claude Code", body: "Found the cause.", created_at: now, updated_at: now }],
  });
  await openLive(b.page, team.issuesUrl);
  await issueRow(b.page, "Agents write here").click();
  const card = activity(b.page).getByRole("listitem", { name: `Comment by ${a.userId}` });
  await expect(card).toContainText(`${a.userId} (via Claude Code)`);
  await expect(card.locator(".agent-badge")).toHaveText("Agent");
  await expect(card).toContainText("Found the cause.");
});

test("attach an image and see it render, also in a second browser", async ({ team }) => {
  const { a, b } = team;
  await openNewIssue(team, "Screenshot attached", [a, b]);
  await a.page.locator('input[type="file"]').setInputFiles({ name: "safari.png", mimeType: "image/png", buffer: PNG });
  for (const page of [a.page, b.page]) {
    const image = attachments(page).getByRole("img", { name: "safari.png" });
    await expect(image).toBeVisible({ timeout: 10_000 });
    // Loaded from the files route, not only placed.
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(1);
    await expect(attachments(page)).toContainText(a.userId);
  }
  // The upload's row went once the attachment arrived.
  await expect(attachments(a.page).getByRole("status")).toHaveCount(0);
});

test("a file over 10 MB is refused before sending", async ({ team }) => {
  const { a } = team;
  await openNewIssue(team, "Too big to attach", [a]);
  let sent = 0;
  await a.page.route("**/attachments", (route) => {
    sent++;
    return route.continue();
  });
  await a.page
    .locator('input[type="file"]')
    .setInputFiles({ name: "huge.png", mimeType: "image/png", buffer: Buffer.alloc(10 * 1024 * 1024 + 1, 0x89) });
  await expect(a.page.getByText("That file is over 10 MB. Choose a smaller one.")).toBeVisible();
  expect(sent).toBe(0);
});

test("removing an attachment hides it in both browsers", async ({ team }) => {
  const { a, b } = team;
  await openNewIssue(team, "Attach, then remove", [a, b]);
  await a.page.locator('input[type="file"]').setInputFiles({ name: "notes.png", mimeType: "image/png", buffer: PNG });
  await expect(attachments(b.page).getByRole("img", { name: "notes.png" })).toBeVisible({ timeout: 10_000 });
  await attachments(a.page).getByRole("button", { name: "Remove notes.png" }).click();
  await expect(attachments(a.page).getByRole("img", { name: "notes.png" })).toHaveCount(0);
  await expect(attachments(b.page).getByRole("img", { name: "notes.png" })).toHaveCount(0);
  // It stays gone after a reload.
  await b.page.reload();
  await expect(issueTitle(b.page)).toHaveText("Attach, then remove");
  await expect(attachments(b.page).getByRole("img")).toHaveCount(0);
});
