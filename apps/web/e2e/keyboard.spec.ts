// Task 2.7: the one keymap (shortcuts.ts) and the command palette. Each shortcut does its action; a key
// typed into a field stays a character; keys are ignored while a menu is open (the board's Alt moves
// included, the Task 2.5 defect); `?` opens the shortcut list; E marks the focused Inbox row read.
import type { Page } from "@playwright/test";
import { createIssue, expect, issueRow, issueTitle, openLive, test } from "./fixtures";

/** The list's issue ids, top to bottom. */
const rowIds = (page: Page) => page.locator("[data-issue-id]").evaluateAll((els) => els.map((e) => e.getAttribute("data-issue-id")!));
const rowLink = (page: Page, id: string) => page.locator(`[data-issue-id="${id}"]`).getByRole("link");
/** Puts the focus on the page itself (no field, no control): a click on the page title. */
const focusPage = (page: Page) => page.getByRole("main").getByRole("heading", { level: 1 }).click();

test("each shortcut does its action", async ({ team }) => {
  const { a } = team;
  const page = a.page;
  await openLive(page, team.issuesUrl);

  // C: the New issue dialog.
  await focusPage(page);
  await page.keyboard.press("c");
  const dialog = page.getByRole("dialog", { name: "New issue" });
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  for (const title of ["Alpha keyboard issue", "Beta keyboard issue", "Gamma keyboard issue"]) await createIssue(page, title);
  await expect(page.locator("[data-issue-id]")).toHaveCount(3);
  const [first, second] = (await rowIds(page)) as [string, string, string];

  // /: the query bar (Task 3.7).
  await focusPage(page);
  await page.keyboard.press("/");
  await expect(page.getByRole("searchbox", { name: "Filter issues" })).toBeFocused();
  await expect(page.getByRole("searchbox", { name: "Filter issues" })).toHaveText("");

  // J and K move the focus along the rows; the focused row's link takes the DOM focus.
  await focusPage(page);
  await page.keyboard.press("j");
  await expect(rowLink(page, first)).toBeFocused();
  await expect(page.locator(`[data-issue-id="${first}"]`)).toHaveAttribute("data-focused", "true");
  await page.keyboard.press("j");
  await expect(rowLink(page, second)).toBeFocused();
  await page.keyboard.press("k");
  await expect(rowLink(page, first)).toBeFocused();
  await expect(page.locator(`[data-issue-id="${second}"]`)).not.toHaveAttribute("data-focused");

  // X selects the focused row; Esc clears the selection, then the focus.
  await page.keyboard.press("x");
  await expect(page.getByRole("checkbox", { name: /^Select / }).first()).toBeChecked();
  await expect(page.getByRole("toolbar")).toContainText("1 selected");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("toolbar")).toHaveCount(0);
  await expect(page.locator(`[data-issue-id="${first}"]`)).toHaveAttribute("data-focused", "true");
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-focused]")).toHaveCount(0);

  // S on the focused row opens its status picker; Esc closes it and the row keeps the focus.
  await page.keyboard.press("j");
  await page.keyboard.press("s");
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByText("Status", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(page.locator(`[data-issue-id="${first}"]`)).toHaveAttribute("data-focused", "true");

  // Enter opens the focused issue.
  await page.keyboard.press("k");
  await expect(rowLink(page, first)).toBeFocused();
  const firstTitle = (await page.locator(`[data-issue-id="${first}"]`).getByRole("link").innerText()).trim();
  await page.keyboard.press("Enter");
  await expect(issueTitle(page)).toHaveText(firstTitle);

  // On the issue page S, P, A and L open the properties panel's pickers; P chooses High.
  await page.keyboard.press("s");
  await expect(page.getByRole("menu")).toContainText("Status");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.keyboard.press("p");
  await page.getByRole("menuitemradio", { name: "High" }).click();
  await expect(page.getByRole("button", { name: "Priority: High" }).first()).toBeVisible();
  await page.keyboard.press("a");
  await expect(page.getByRole("menuitemradio", { name: "Unassigned" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.keyboard.press("l");
  await expect(page.getByRole("combobox", { name: "Labels" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("combobox", { name: "Labels" })).toHaveCount(0);
  // `/` does nothing here: the issue page has no search box.
  await page.keyboard.press("/");
  await expect(page.getByRole("searchbox")).toHaveCount(0);

  // Esc goes back to the list.
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(new RegExp(`/w/${team.slug}/issues$`));
  await expect(issueRow(page, firstTitle)).toBeVisible();

  // Mod+K: the palette finds an issue by its title and opens it.
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  // Layout §6's order: Issues (once there is a query), Navigation, Actions.
  const headings = () => palette.locator("[cmdk-group-heading]").allInnerTexts();
  await expect.poll(headings).toEqual(["NAVIGATION", "ACTIONS"]);
  await page.keyboard.type("beta");
  const beta = palette.getByRole("option", { name: /Beta keyboard issue/ });
  await expect(beta).toHaveAttribute("aria-selected", "true");
  expect((await headings())[0]).toBe("ISSUES");
  await page.keyboard.press("Enter");
  await expect(palette).toBeHidden();
  await expect(issueTitle(page)).toHaveText("Beta keyboard issue");

  // The palette's field action: change the open issue's status to In Progress.
  await page.keyboard.press("Control+k");
  await palette.getByRole("option", { name: /Change status/ }).click();
  await page.keyboard.type("progress");
  await page.keyboard.press("Enter");
  await expect(palette).toBeHidden();
  await expect(page.getByRole("button", { name: "Status: In Progress" }).first()).toBeVisible();

  // And it navigates: Inbox.
  await page.keyboard.press("Control+k");
  await page.keyboard.type("inbox");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/w/${team.slug}/inbox`));
});

test("Mod+K pressed while the palette that opened an issue is still leaving opens it again on that issue", async ({ team }) => {
  // The palette hides in the frame its page shows and unmounts a frame later (command-palette.tsx `goTo`). Slowed
  // frames hold that window open, as a loaded machine did when this flaked in "each shortcut does its action".
  const page = team.a.page;
  await page.addInitScript(() => {
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => raf((t) => void setTimeout(() => cb(t), 300));
  });
  await openLive(page, team.issuesUrl);
  await createIssue(page, "Delta keyboard issue");
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await page.keyboard.type("delta");
  await expect(palette.getByRole("option", { name: /Delta keyboard issue/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(issueTitle(page)).toHaveText("Delta keyboard issue");
  await page.keyboard.press("Control+k");
  await expect(palette.getByRole("option", { name: /Change status/ })).toBeVisible();
});

test("typing c inside the title field types a c", async ({ team }) => {
  const page = team.a.page;
  await openLive(page, team.issuesUrl);
  await focusPage(page);
  await page.keyboard.press("c");
  const dialog = page.getByRole("dialog", { name: "New issue" });
  const title = dialog.getByLabel("Title");
  await expect(title).toBeFocused();
  await page.keyboard.type("cc jkx sp?");
  await expect(title).toHaveValue("cc jkx sp?");
  await expect(page.getByRole("dialog")).toHaveCount(1);
  await page.keyboard.press("Control+Enter");
  await expect(dialog).toBeHidden();

  // The query bar and the issue page's title field keep their characters too.
  await page.keyboard.press("/");
  await page.keyboard.type("c");
  await expect(page.getByRole("searchbox", { name: "Filter issues" })).toHaveText("c");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // The query bar matches whole words (Task 3.7): "c" matches no row here, so Escape clears it before the next step.
  await page.keyboard.press("Escape");
  await issueRow(page, "cc jkx sp?").click();
  await issueTitle(page).getByRole("button").click();
  const field = page.getByRole("textbox", { name: "Title" });
  await field.press("End");
  await page.keyboard.type("c");
  await expect(field).toHaveValue("cc jkx sp?c");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("keys are ignored while a menu is open", async ({ team }) => {
  const page = team.a.page;
  await openLive(page, team.issuesUrl);
  for (const title of ["Menu issue one", "Menu issue two", "Menu issue three"]) await createIssue(page, title);

  // A row's status menu is open: J, X and C do nothing.
  await page.getByRole("button", { name: /^Status: / }).first().click();
  await expect(page.getByRole("menu")).toBeVisible();
  for (const key of ["j", "x", "c"]) await page.keyboard.press(key);
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(page.locator("[data-focused], [data-selected]")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "New issue" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  // The board in manual order: Alt+↑ with the card's Move menu open leaves the card where it is.
  await page.getByRole("group", { name: "Layout" }).getByRole("button", { name: "Board" }).click();
  await page.getByRole("button", { name: /^Display/ }).click();
  await page.getByRole("menuitemradio", { name: "Manual" }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  const todo = page.locator('section[data-column-id$=":Todo"]');
  const order = () => todo.locator("[data-card-id]").evaluateAll((els) => els.map((e) => e.getAttribute("data-card-id")));
  await expect.poll(async () => (await order()).length).toBe(3);
  const before = await order();
  const second = todo.locator(`[data-card-id="${before[1]}"]`);
  await second.hover();
  await second.getByRole("button", { name: /^Move / }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Alt+ArrowUp");
  await page.keyboard.press("Alt+Home");
  await expect(page.getByRole("menu")).toBeVisible();
  expect(await order()).toEqual(before);

  // Closed, the same key moves it (the focus is back on the card's Move button).
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.keyboard.press("Alt+ArrowUp");
  await expect.poll(order).toEqual([before[1], before[0], before[2]]);
});

test("? opens the shortcut list", async ({ team }) => {
  const page = team.a.page;
  await openLive(page, team.issuesUrl);
  await focusPage(page);
  await page.keyboard.press("?");
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help).toBeVisible();
  // Every area of the keymap, with its keys.
  for (const area of ["Anywhere", "Lists and board", "Focused issue", "Inbox", "Board in manual order"]) {
    await expect(help.getByRole("region", { name: area })).toBeVisible();
  }
  await expect(help.getByRole("region", { name: "Anywhere" })).toContainText("Open the command palette");
  await expect(help.getByRole("region", { name: "Inbox" })).toContainText("Mark read");
  // Keys typed in the open list are not shortcuts.
  await page.keyboard.press("c");
  await expect(page.getByRole("dialog", { name: "New issue" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(help).toBeHidden();

  // The sidebar's keyboard button opens it too.
  await page.getByRole("button", { name: "Keyboard shortcuts" }).click();
  await expect(help).toBeVisible();
});

test("E marks the focused inbox item read", async ({ team }) => {
  const { a, b } = team;
  await Promise.all([openLive(a.page, team.issuesUrl), openLive(b.page, team.issuesUrl)]);
  // A assigns B with the keyboard on the issue page.
  await createIssue(a.page, "Keyboard inbox issue");
  await issueRow(a.page, "Keyboard inbox issue").click();
  await expect(issueTitle(a.page)).toHaveText("Keyboard inbox issue");
  await a.page.keyboard.press("a");
  await a.page.getByRole("menuitemradio", { name: b.userId }).click();
  await expect(a.page.getByRole("button", { name: `Assignee: ${b.userId}` }).first()).toBeVisible();

  const inboxLink = b.page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: /^Inbox/ });
  await expect(inboxLink).toHaveAccessibleName("Inbox, 1 unread", { timeout: 5_000 });
  // E outside the Inbox does nothing.
  await focusPage(b.page);
  await b.page.keyboard.press("e");
  await expect(inboxLink).toHaveAccessibleName("Inbox, 1 unread");

  await inboxLink.click();
  const row = b.page.getByRole("listitem").getByRole("link").filter({ hasText: "Keyboard inbox issue" });
  await expect(row).toHaveAccessibleName(/, unread$/);
  await b.page.keyboard.press("j");
  await expect(row).toBeFocused();
  await b.page.keyboard.press("e");
  await expect(row).not.toHaveAccessibleName(/, unread$/);
  await expect(inboxLink).toHaveAccessibleName("Inbox");
});

test("single-key shortcuts turn off in Settings → Profile, and stay off after a reload", async ({ team }) => {
  const page = team.a.page;
  await openLive(page, team.issuesUrl);
  await createIssue(page, "Shortcut switch issue");
  await page.goto(`/w/${team.slug}/settings/profile`);
  const toggle = page.getByRole("switch", { name: "Single-key shortcuts" });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await page.reload();
  await expect(page.getByRole("switch", { name: "Single-key shortcuts" })).not.toBeChecked({ timeout: 15_000 });

  await page.goto(team.issuesUrl);
  await expect(issueRow(page, "Shortcut switch issue")).toBeVisible({ timeout: 15_000 });
  await focusPage(page);
  for (const key of ["c", "j", "?"]) await page.keyboard.press(key);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("[data-focused]")).toHaveCount(0);
  // Mod+K still opens the palette, and the shortcut list says how to turn the keys back on.
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("dialog", { name: "Command palette" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Keyboard shortcuts" }).click();
  const help = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await expect(help).toContainText("Single-key shortcuts are off");
  await help.getByRole("link", { name: "Settings → Profile" }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${team.slug}/settings/profile$`));
  await page.getByRole("switch", { name: "Single-key shortcuts" }).click();
  await page.goto(team.issuesUrl);
  await expect(issueRow(page, "Shortcut switch issue")).toBeVisible({ timeout: 15_000 });
  await focusPage(page);
  await page.keyboard.press("c");
  await expect(page.getByRole("dialog", { name: "New issue" })).toBeVisible();
});

test("below 1024px: / opens the filter box, L falls back to the palette, Esc clears the focus", async ({ team }) => {
  const page = team.a.page;
  await page.setViewportSize({ width: 800, height: 900 });
  await openLive(page, team.issuesUrl);
  await createIssue(page, "Narrow keyboard issue");
  await focusPage(page);
  await page.keyboard.press("/");
  await expect(page.getByRole("searchbox", { name: "Filter issues" })).toBeFocused();
  await focusPage(page);
  await page.keyboard.press("j");
  await expect(page.locator("[data-focused]")).toHaveCount(1);
  // The row shows no labels picker below 1024px: L opens the palette's labels page for the issue.
  await page.keyboard.press("l");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  await expect(palette).toBeVisible();
  await expect(palette.getByRole("combobox")).toHaveAttribute("placeholder", "Change labels…");
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-focused]")).toHaveCount(0);
});

test("a viewer's S and L open nothing", async ({ team }) => {
  await openLive(team.a.page, team.issuesUrl);
  await createIssue(team.a.page, "Viewer keyboard issue");
  const page = team.viewer.page;
  await openLive(page, team.issuesUrl);
  await expect(issueRow(page, "Viewer keyboard issue")).toBeVisible();
  await focusPage(page);
  await page.keyboard.press("j");
  await expect(page.locator("[data-focused]")).toHaveCount(1);
  for (const key of ["s", "l", "p", "a"]) await page.keyboard.press(key);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
});
