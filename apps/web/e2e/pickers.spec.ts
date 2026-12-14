// Task 2.8 (review fix round 1): a row's pickers are plain buttons until used (components/issues/pickers.tsx). Every
// way of using one must open it on the first try: a screen reader's or voice control's activation (focus, then a
// click, with no hover), a tap, the keyboard. A pan that starts on a label chip must not open anything.
import type { Locator, Page } from "@playwright/test";
import { createIssue, expect, issueRow, openLive, test } from "./fixtures";

/** The row of the issue titled `title`. */
const rowOf = (page: Page, title: string) => issueRow(page, title).locator("xpath=ancestor::*[@data-issue-id][1]");

/** A picker that has not mounted its menu yet: the sleeping button carries no Radix trigger id. */
const expectSleeping = (picker: Locator) => expect(picker).not.toHaveAttribute("id", /.+/);

async function openWithIssue(page: Page, url: string, title: string): Promise<Locator> {
  await openLive(page, url);
  await createIssue(page, title);
  // Nothing hovers the row: the pointer rests in the top-left corner, over the sidebar.
  await page.mouse.move(0, 0);
  return rowOf(page, title);
}

test("a screen reader's activation opens a sleeping picker on the first try", async ({ team }) => {
  const page = team.a.page;
  const row = await openWithIssue(page, team.issuesUrl, "Activate me without a pointer");
  const priority = row.getByRole("button", { name: /^Priority: / });
  await expectSleeping(priority);

  // As assistive tech activates a button: focus, then (in a later task) a click on the same node, with no
  // pointer or key events before it.
  await priority.focus();
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  await priority.dispatchEvent("click");
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(page.getByRole("menuitemradio", { name: "Urgent" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();

  // The labels picker (a dialog, opened on click) the same way.
  const labels = row.getByRole("button", { name: "Add labels" });
  await expectSleeping(labels);
  await labels.focus();
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)));
  await labels.dispatchEvent("click");
  await expect(page.getByRole("combobox", { name: "Labels" })).toBeVisible();
});

test("on touch, a pan that starts on a label chip opens nothing; a tap opens the labels picker", async ({ team }) => {
  const page = team.a.page;
  const row = await openWithIssue(page, team.issuesUrl, "Scroll past my labels");
  const labels = row.getByRole("button", { name: "Add labels" });
  await expectSleeping(labels);
  const touch = { pointerType: "touch", isPrimary: true, button: 0, buttons: 1, pointerId: 7 };

  // A pan: the finger goes down on the chip, moves, and the browser takes it over as a scroll (pointercancel, no click).
  await labels.dispatchEvent("pointerdown", touch);
  await labels.dispatchEvent("pointermove", { ...touch, clientY: 10 });
  await labels.dispatchEvent("pointercancel", { ...touch, buttons: 0 });
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 50)));
  await expect(page.getByRole("combobox", { name: "Labels" })).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expectSleeping(labels);

  // A tap: down, up without moving, and the click the browser sends for it.
  await labels.dispatchEvent("pointerdown", touch);
  await labels.dispatchEvent("pointerup", { ...touch, buttons: 0 });
  await labels.dispatchEvent("click");
  await expect(page.getByRole("combobox", { name: "Labels" })).toBeVisible();
});

test("the keyboard opens a sleeping picker, and Space toggles the row's checkbox", async ({ team }) => {
  const page = team.a.page;
  const row = await openWithIssue(page, team.issuesUrl, "Drive me by keys");
  const checkbox = row.getByRole("checkbox");
  await checkbox.focus();
  await page.keyboard.press("Space");
  await expect(checkbox).toHaveAttribute("aria-checked", "true");
  await page.keyboard.press("Space");
  await expect(checkbox).toHaveAttribute("aria-checked", "false");

  // Tab from the checkbox lands on the priority picker, still asleep (no swap on focus), and Enter opens it.
  await page.keyboard.press("Tab");
  const priority = row.getByRole("button", { name: /^Priority: / });
  await expect(priority).toBeFocused();
  await expectSleeping(priority);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  // Esc closes it and the focus is back on the picker, now the menu's own trigger.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(row.getByRole("button", { name: /^Priority: / })).toBeFocused();
});

test("a mouse press that beats the hover's render opens the picker at once", async ({ team }) => {
  const page = team.a.page;
  const row = await openWithIssue(page, team.issuesUrl, "Press me before the hover renders");
  const status = row.getByRole("button", { name: /^Status: / });
  await expectSleeping(status);
  // The pointer enters and presses in the same task, so React has not rendered the hover's wake when the press
  // lands on the sleeping button: the press itself must open the menu (its click would reach no trigger).
  await status.evaluate((button) => {
    const at = { bubbles: true, cancelable: true, composed: true, pointerType: "mouse", isPrimary: true, pointerId: 1 };
    button.dispatchEvent(new PointerEvent("pointerover", { ...at, relatedTarget: document.body }));
    button.dispatchEvent(new PointerEvent("pointerdown", { ...at, button: 0, buttons: 1 }));
  });
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(page.getByRole("menuitemradio", { name: "Backlog" })).toBeVisible();
});

test("a mouse passing over a picker that has the keyboard focus keeps the focus on it", async ({ team }) => {
  const page = team.a.page;
  const row = await openWithIssue(page, team.issuesUrl, "Hover me while focused");
  await row.getByRole("checkbox").focus();
  await page.keyboard.press("Tab");
  const priority = row.getByRole("button", { name: /^Priority: / });
  await expect(priority).toBeFocused();
  await expectSleeping(priority);
  // The hover mounts the menu closed in place of the sleeping button: the new trigger takes the focus back.
  await priority.hover();
  await expect(priority).toHaveAttribute("id", /.+/);
  await expect(priority).toBeFocused();
  await expect(page.getByRole("menu")).toHaveCount(0);
  // And it still opens from the keyboard.
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
});
