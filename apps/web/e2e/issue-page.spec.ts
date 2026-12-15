// Task 2.6: the issue page (layout spec §5): title and description edited in place, activity, comments with
// mentions, the properties panel and attachments. The e2e server runs `env.local`, which has R2 on.
import { ISSUE_TEXT_MAX_BYTES } from "@filigree/domain";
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
    // Opened once the server has assigned the key (the row's name starts with it, not `WEB-?`): a click
    // before the ack opens the page under the issue's id, and the page keeps the URL it was opened with.
    await expect(issueRow(p.page, title)).toHaveAccessibleName(/^WEB-\d+ /);
    await issueRow(p.page, title).click();
    await expect(issueTitle(p.page)).toHaveText(title);
    // The key is assigned, so the page's URL is the key's.
    await expect(p.page).toHaveURL(/\/issue\/WEB-\d+$/);
  }
  return id!;
}

const activity = (page: Page) => page.getByRole("region", { name: "Activity" });
// A combobox: `@` opens the member picker.
const composer = (page: Page) => page.getByRole("combobox", { name: "Comment", exact: true });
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

test("rejected change reverts with a toast", async ({ team, request }) => {
  const { b } = team;
  await routeSockets(b);
  await openNewIssue(team, "Describe me", [team.a, b]);
  // B, a member, edits while offline; meanwhile the owner makes B a viewer.
  await dropSocket(b);
  await b.page.getByRole("button", { name: "Add a description…" }).click();
  const field = b.page.getByRole("textbox", { name: "Description" });
  await field.fill("Written before the downgrade");
  await field.press("Control+Enter");
  // Optimistic: shown at once, with the unconfirmed underline.
  const shown = b.page.getByRole("article").locator(".markdown");
  await expect(shown).toHaveText("Written before the downgrade");
  await expect(shown).toHaveClass(/unconfirmed/);
  await devCall(request, "POST", "member", { workspaceId: team.workspaceId, userId: b.userId, role: "viewer" });

  restoreSocket(b);
  await expect(b.page.getByText("You don't have permission to change this issue")).toBeVisible({ timeout: 15_000 });
  await expect(b.page.getByText("Written before the downgrade")).toHaveCount(0);
});

test("text over the issue's byte cap is refused before sending, in the editor and the New issue dialog", async ({ team }) => {
  const { a } = team;
  await openNewIssue(team, "Long text", [a]);
  // Words of 2-byte letters, 50,004 bytes in 27,780 characters: under the field's 50,000-character ceiling, over the byte cap.
  const tooLong = "éééé ".repeat(Math.ceil((ISSUE_TEXT_MAX_BYTES + 1) / 9));
  await a.page.getByRole("button", { name: "Add a description…" }).click();
  const field = a.page.getByRole("textbox", { name: "Description" });
  await field.fill(tooLong);
  await expect(a.page.getByRole("article").getByRole("alert")).toContainText("together hold at most 50,000 bytes");
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(a.page.getByRole("button", { name: "Save" })).toBeDisabled();
  await field.press("Control+Enter");
  await expect(field).toBeVisible(); // still editing: nothing was sent
  await field.fill("Short enough");
  await expect(a.page.getByRole("article").getByRole("alert")).toHaveCount(0);
  await field.press("Control+Enter");
  await expect(a.page.getByRole("article").locator(".markdown")).toHaveText("Short enough");

  await a.page.goto(team.issuesUrl);
  await a.page.getByRole("main").getByRole("button", { name: "New issue" }).first().click();
  const dialog = a.page.getByRole("dialog", { name: "New issue" });
  await dialog.getByLabel("Title").fill("Too long to file");
  await dialog.getByRole("textbox", { name: "Description" }).fill(tooLong);
  // The field stops growing at half the screen, so the footer (its alert and the buttons) stays in view.
  await dialog.getByRole("button", { name: "Create issue" }).click();
  await expect(dialog.getByRole("alert")).toContainText("together hold at most 50,000 bytes");
  await expect(dialog).toBeVisible();
  await dialog.press("Escape");
  await expect(issueRow(a.page, "Too long to file")).toHaveCount(0);
});

test("a viewer gets no edit affordances", async ({ team }) => {
  const { a, viewer } = team;
  await openNewIssue(team, "Read, but do not touch", [a, viewer]);
  await a.page.getByRole("button", { name: "Add a description…" }).click();
  await a.page.getByRole("textbox", { name: "Description" }).fill("Only **members** edit this.");
  await a.page.getByRole("textbox", { name: "Description" }).press("Control+Enter");
  await attachments(a.page).locator('input[type="file"]').setInputFiles({ name: "readme.png", mimeType: "image/png", buffer: PNG });

  const page = viewer.page;
  await expect(page.getByRole("article").locator(".markdown")).toHaveText("Only members edit this.");
  await expect(attachments(page).getByRole("img", { name: "readme.png" })).toBeVisible({ timeout: 10_000 });
  // The title is a heading only and the description text only; no Attach, file input, remove or comment box.
  await expect(issueTitle(page).getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Edit description" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Attach" })).toHaveCount(0);
  await expect(attachments(page).locator('input[type="file"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Remove readme.png" })).toHaveCount(0);
  await expect(composer(page)).toHaveCount(0);
  // Clicking the text opens nothing.
  await page.getByRole("article").locator(".markdown").click();
  await expect(page.getByRole("textbox", { name: "Description" })).toHaveCount(0);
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
  await attachments(a.page).locator('input[type="file"]').setInputFiles({ name: "safari.png", mimeType: "image/png", buffer: PNG });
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
  await attachments(a.page)
    .locator('input[type="file"]')
    .setInputFiles({ name: "huge.png", mimeType: "image/png", buffer: Buffer.alloc(10 * 1024 * 1024 + 1, 0x89) });
  await expect(a.page.getByText("That file is over 10 MB. Choose a smaller one.")).toBeVisible();
  expect(sent).toBe(0);
});

test("removing an attachment hides it at once, then removes it in both browsers when Undo has passed", async ({ team }) => {
  const { a, b } = team;
  await openNewIssue(team, "Attach, then remove", [a, b]);
  await attachments(a.page).locator('input[type="file"]').setInputFiles({ name: "notes.png", mimeType: "image/png", buffer: PNG });
  await expect(attachments(b.page).getByRole("img", { name: "notes.png" })).toBeVisible({ timeout: 10_000 });
  await expect(attachments(a.page).getByRole("listitem")).toHaveCount(1);
  await attachments(a.page).getByRole("button", { name: "Remove notes.png" }).click();
  // Hidden here at once, with Undo; nothing is sent yet, so B still has it.
  await expect(attachments(a.page).getByRole("listitem")).toHaveCount(0);
  await expect(a.page.getByText("Attachment removed")).toBeVisible();
  await expect(a.page.getByRole("button", { name: "Undo", exact: true })).toBeVisible();
  await expect(attachments(b.page).getByRole("img", { name: "notes.png" })).toBeVisible();
  // Gone from both once the window ends, rows and all: the uploader's finished upload does not come back as
  // "Uploading".
  for (const page of [a.page, b.page]) {
    await expect(attachments(page).getByRole("listitem")).toHaveCount(0, { timeout: 15_000 });
    await expect(attachments(page).getByRole("status")).toHaveCount(0);
  }
  await expect(a.page.getByText("Attachment removed")).toHaveCount(0);
  await expect(a.page.getByText("notes.png")).toHaveCount(0);
  // It stays gone after a reload.
  await b.page.reload();
  await expect(issueTitle(b.page)).toHaveText("Attach, then remove");
  await expect(attachments(b.page).getByRole("img")).toHaveCount(0);
});

test("Undo after removing an attachment keeps the file in both browsers", async ({ team }) => {
  const { a, b } = team;
  await openNewIssue(team, "Attach, remove, undo", [a, b]);
  await attachments(a.page).locator('input[type="file"]').setInputFiles({ name: "keep.png", mimeType: "image/png", buffer: PNG });
  await expect(attachments(b.page).getByRole("img", { name: "keep.png" })).toBeVisible({ timeout: 10_000 });
  await expect(attachments(a.page).getByRole("listitem")).toHaveCount(1);
  await attachments(a.page).getByRole("button", { name: "Remove keep.png" }).click();
  await expect(attachments(a.page).getByRole("listitem")).toHaveCount(0);
  await a.page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(attachments(a.page).getByRole("img", { name: "keep.png" })).toBeVisible();
  // Past the undo window nothing was sent: both still have it, B after a reload too (the server's copy).
  await a.page.waitForTimeout(6_500);
  await expect(attachments(a.page).getByRole("img", { name: "keep.png" })).toBeVisible();
  await expect(attachments(b.page).getByRole("img", { name: "keep.png" })).toBeVisible();
  await b.page.reload();
  await expect(issueTitle(b.page)).toHaveText("Attach, remove, undo");
  await expect(attachments(b.page).getByRole("img", { name: "keep.png" })).toBeVisible({ timeout: 10_000 });
});

test("click an attachment opens the viewer", async ({ team }) => {
  const { a } = team;
  await openNewIssue(team, "Open the viewer", [a]);
  await attachments(a.page).locator('input[type="file"]').setInputFiles({ name: "safari.png", mimeType: "image/png", buffer: PNG });
  await attachments(a.page).getByRole("img", { name: "safari.png" }).click();
  const viewer = a.page.getByRole("dialog", { name: "safari.png" });
  await expect(viewer).toBeVisible();
  const url = a.page.url();
  await a.page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);
  expect(a.page.url()).toBe(url);
});

test("removed file reads File removed", async ({ team }) => {
  const { a, b } = team;
  await openNewIssue(team, "Reference then remove", [a, b]);
  await attachments(a.page).locator('input[type="file"]').setInputFiles({ name: "safari.png", mimeType: "image/png", buffer: PNG });
  const image = attachments(a.page).getByRole("img", { name: "safari.png" });
  await expect(image).toBeVisible({ timeout: 10_000 });
  const src = await image.getAttribute("src");
  const id = src!.split("/").pop();
  await composer(a.page).fill(`![safari](/api/w/${team.workspaceId}/files/${id})`);
  await composer(a.page).press("Control+Enter");
  const card = (page: Page) => activity(page).getByRole("listitem", { name: `Comment by ${a.userId}` });
  await expect(card(b.page).getByRole("img", { name: "safari.png" })).toBeVisible({ timeout: 10_000 });
  await attachments(a.page).getByRole("button", { name: "Remove safari.png" }).click();
  for (const page of [a.page, b.page]) {
    await expect(card(page)).toContainText("File removed", { timeout: 15_000 });
    await expect(card(page).getByRole("img")).toHaveCount(0);
  }
});

test("a comment draft stays with its issue when the Inbox pane switches", async ({ team }) => {
  const { a, b } = team;
  await Promise.all([openLive(a.page, team.issuesUrl), openLive(b.page, `/w/${team.slug}/inbox`)]);
  // Two notifications for B: A assigns B two issues.
  for (const title of ["First for B", "Second for B"]) {
    await createIssue(a.page, title);
    await issueRow(a.page, title).click();
    await expect(issueTitle(a.page)).toHaveText(title);
    await a.page.getByRole("button", { name: "Assignee: unassigned" }).click();
    await a.page.getByRole("menuitemradio", { name: b.userId }).click();
    await expect(a.page.getByRole("button", { name: `Assignee: ${b.userId}` })).toBeVisible();
    await a.page.goBack();
  }
  // The Inbox has its own h1: the pane's title is the article's.
  const paneTitle = b.page.getByRole("article").getByRole("heading", { level: 1 });
  const row = (title: string) => b.page.locator("a[data-notification-id]").filter({ hasText: title });
  await expect(row("Second for B")).toBeVisible({ timeout: 10_000 });

  await row("First for B").click();
  await expect(paneTitle).toHaveText("First for B");
  await composer(b.page).fill("A draft for the first issue");
  // Another notification: its issue starts with an empty box, and Ctrl+Enter there posts nothing.
  await row("Second for B").click();
  await expect(paneTitle).toHaveText("Second for B");
  await expect(composer(b.page)).toHaveValue("");
  await composer(b.page).press("Control+Enter");
  await expect(activity(b.page).getByRole("listitem", { name: /^Comment by/ })).toHaveCount(0);
  // Nor did it reach the first issue.
  await row("First for B").click();
  await expect(paneTitle).toHaveText("First for B");
  // The activity renders a frame after the page: wait for its section (the composer is in it), or the count of 0
  // below could pass before the comments are there (final review B-M10).
  await expect(composer(b.page)).toBeVisible();
  await expect(activity(b.page).getByRole("listitem", { name: /^Comment by/ })).toHaveCount(0);
});

test("paste into the comment uploads once", async ({ team }) => {
  const { a, b } = team;
  await openNewIssue(team, "Paste a screenshot", [a, b]);
  let posts = 0;
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  await a.page.route("**/attachments", async (route) => {
    if (route.request().method() === "POST") {
      posts++;
      await held;
    }
    await route.continue();
  });
  const box = composer(a.page);
  await box.click();
  await box.evaluate((el, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], "shot.png", { type: "image/png" }));
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, [...PNG]);
  // In flight: the placeholder is in the text, the status says so, and the comment cannot be sent.
  await expect(box).toHaveValue("![Uploading shot.png\u2026]()\n");
  await expect(a.page.getByRole("status").filter({ hasText: "Uploading 1 file\u2026" })).toBeVisible();
  await expect(a.page.getByRole("button", { name: "Comment", exact: true })).toBeDisabled();
  release();
  await expect(box).toHaveValue(/^!\[shot\.png\]\(\/api\/w\/[^/]+\/files\/[^)]+\)\n$/);
  await a.page.getByRole("button", { name: "Comment", exact: true }).click();
  for (const page of [a.page, b.page]) {
    const card = activity(page).getByRole("listitem", { name: `Comment by ${a.userId}` });
    await expect(card.locator('img[alt="shot.png"]')).toBeVisible({ timeout: 10_000 });
    await expect(attachments(page).getByRole("listitem")).toHaveCount(1);
  }
  expect(posts).toBe(1);
});

test("a file dropped on the comment box uploads once and is referenced", async ({ team }) => {
  const { a } = team;
  await openNewIssue(team, "Drop a screenshot", [a]);
  let posts = 0;
  await a.page.route("**/attachments", async (route) => {
    if (route.request().method() === "POST") posts++;
    await route.continue();
  });
  const box = composer(a.page);
  await box.evaluate((el, bytes) => {
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array(bytes)], "dropped.png", { type: "image/png" }));
    el.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  }, [...PNG]);
  await expect(box).toHaveValue(/^!\[dropped\.png\]\(\/api\/w\/[^/]+\/files\/[^)]+\)\n$/, { timeout: 10_000 });
  await expect(attachments(a.page).getByRole("listitem")).toHaveCount(1);
  expect(posts).toBe(1);
});

test("the viewer steps between attachments with the arrow keys", async ({ team }) => {
  const { a } = team;
  await openNewIssue(team, "Step through files", [a]);
  const input = attachments(a.page).locator('input[type="file"]');
  await input.setInputFiles({ name: "first.png", mimeType: "image/png", buffer: PNG });
  await expect(attachments(a.page).getByRole("img", { name: "first.png" })).toBeVisible({ timeout: 10_000 });
  await input.setInputFiles({ name: "second.png", mimeType: "image/png", buffer: PNG });
  await expect(attachments(a.page).getByRole("img", { name: "second.png" })).toBeVisible({ timeout: 10_000 });
  await attachments(a.page).getByRole("img", { name: "first.png" }).click();
  await expect(a.page.getByRole("dialog", { name: "first.png" })).toBeVisible();
  await a.page.keyboard.press("ArrowRight");
  await expect(a.page.getByRole("dialog", { name: "second.png" })).toBeVisible();
  await a.page.keyboard.press("ArrowLeft");
  await expect(a.page.getByRole("dialog", { name: "first.png" })).toBeVisible();
});

test("the viewer header fits a phone", async ({ team }) => {
  const { a } = team;
  await openNewIssue(team, "Viewer on a phone", [a]);
  await attachments(a.page).locator('input[type="file"]').setInputFiles({ name: "a-fairly-long-screenshot-name.png", mimeType: "image/png", buffer: PNG });
  await expect(attachments(a.page).getByRole("img", { name: "a-fairly-long-screenshot-name.png" })).toBeVisible({ timeout: 10_000 });
  // Narrowed once the page is open: the phone layout has its own navigation, which is not under test here.
  await a.page.setViewportSize({ width: 375, height: 700 });
  await attachments(a.page).getByRole("img", { name: "a-fairly-long-screenshot-name.png" }).click();
  const viewer = a.page.getByRole("dialog", { name: "a-fairly-long-screenshot-name.png" });
  await expect(viewer).toBeVisible();
  const close = await viewer.getByRole("button", { name: "Close" }).boundingBox();
  const dialog = await viewer.boundingBox();
  expect(close!.x).toBeGreaterThanOrEqual(dialog!.x);
  expect(close!.x + close!.width).toBeLessThanOrEqual(dialog!.x + dialog!.width);
  expect(close!.x + close!.width).toBeLessThanOrEqual(375);
  const title = await viewer.getByRole("heading", { name: "a-fairly-long-screenshot-name.png" }).boundingBox();
  expect(title!.width).toBeGreaterThan(100);
});

test("attach files button in the comment box", async ({ team }) => {
  const { a } = team;
  await openNewIssue(team, "Attach from the comment", [a]);
  await a.page.getByLabel("Attach files to the comment").setInputFiles({ name: "clip.png", mimeType: "image/png", buffer: PNG });
  await expect(composer(a.page)).toHaveValue(/^!\[clip\.png\]\(\/api\/w\/[^/]+\/files\/[^)]+\)\n$/, { timeout: 10_000 });
});
