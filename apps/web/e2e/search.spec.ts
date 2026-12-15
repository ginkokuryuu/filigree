// Task 3.7: the query bar (highlighting, errors, autocomplete), the one filter model, saved searches, "Include
// archived", and Gate 3's "filters return in one frame".
//
// The frame gate and the phone measurement of the idle prewarm steps run in the `perf` project (alone on the
// machine, after every other spec, never retried: playwright.config.ts); the other tests in `chromium`.
import type { Page } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { createIssue, devCall, expect, issueRow, openLive, openPerf, PERF_TIMEOUT_MS, perfSeed, personAs, test, type Person } from "./fixtures";

const bar = (page: Page) => page.getByRole("searchbox", { name: "Filter issues" });
const nav = (page: Page) => page.getByRole("navigation", { name: "Workspace" });
const listQuery = (page: Page) => page.locator("[data-query]");

/** Types into the query bar from its end, as a person does. */
async function typeQuery(page: Page, text: string): Promise<void> {
  await bar(page).click();
  await page.keyboard.press("End");
  await page.keyboard.type(text);
}

const functional = () => test.skip(test.info().project.name === "perf", "functional: runs in the chromium project");
const perfOnly = () => test.skip(test.info().project.name !== "perf", "timing: runs in the perf project");

test.describe("the query bar", () => {
  test.beforeEach(functional);

  test("typing WEB-12 finds WEB-12, and the URL keeps the query", async ({ team }) => {
    const page = team.a.page;
    await openLive(page, team.issuesUrl);
    for (const title of ["Ship the fix", "Write the docs", "Follow up"]) await createIssue(page, title);
    await expect(page.locator("[data-issue-id]")).toHaveCount(3);
    await typeQuery(page, "web-2");
    await expect(page.locator("[data-issue-id]")).toHaveCount(1);
    await expect(issueRow(page, "Write the docs")).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBe("web-2");
    // A reload opens the same list.
    await page.reload();
    await expect(bar(page)).toHaveText("web-2");
    await expect(page.locator("[data-issue-id]")).toHaveCount(1);
  });

  test("the Filter menu writes query text, and the legend reads it back", async ({ team }) => {
    const page = team.a.page;
    await openLive(page, team.issuesUrl);
    await createIssue(page, "Crash on login");
    await typeQuery(page, "login");
    await page.getByRole("button", { name: "Filter" }).click();
    await page.getByRole("menuitem", { name: /Priority/ }).hover();
    await page.getByRole("menuitemcheckbox", { name: "No priority" }).click();
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(bar(page)).toHaveText("login priority:none");
    await expect(page.getByRole("button", { name: "Filter, 1 active" })).toBeVisible();
    // A legend click adds the state's name to the same query.
    await page.getByRole("navigation", { name: "States" }).getByRole("button", { name: /^Todo, \d+$/ }).click();
    await expect(bar(page)).toHaveText("login priority:none state:Todo");
    await expect(page.locator("[data-issue-id]")).toHaveCount(1);
    // Clear filters takes the menu's clauses out and keeps the free text.
    await page.getByRole("button", { name: "Filter, 2 active" }).click();
    await page.getByRole("menuitem", { name: "Clear filters" }).click();
    await expect(bar(page)).toHaveText("login");
  });

  test("highlights field names, shows a parse error under the bar and keeps the last list", async ({ team }) => {
    const page = team.a.page;
    await openLive(page, team.issuesUrl);
    await createIssue(page, "Crash on login");
    await typeQuery(page, "crash");
    await expect(listQuery(page)).toHaveAttribute("data-query", "crash");
    // One input event, so no query between the two parses.
    await page.keyboard.insertText(" state:");
    await expect(page.locator("[data-query-error]")).toContainText("expected a value after state:");
    await expect(bar(page)).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator(".query-bar .q-field")).toHaveText("state:");
    await expect(page.locator(".query-bar .q-error")).toHaveText("state:");
    // The list still shows the last query that parsed.
    await expect(listQuery(page)).toHaveAttribute("data-query", "crash");
    await expect(page.locator("[data-issue-id]")).toHaveCount(1);
    await page.keyboard.type(" Todo");
    await expect(bar(page)).not.toHaveAttribute("aria-invalid", "true");
    await expect(listQuery(page)).toHaveAttribute("data-query", "crash state: Todo");
    // Escape closes the suggestions, then clears the query.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("listbox")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(bar(page)).toHaveText("");
  });

  test("typing cach finds the cache issue; a saved search stores cach, and Include archived asks the server for cach", async ({ team }) => {
    const page = team.a.page;
    await openLive(page, team.issuesUrl);
    await createIssue(page, "Cache headers missing");
    await createIssue(page, "Login page");
    // The word being typed matches as a prefix (user ruling 2026-12-15).
    await typeQuery(page, "cach");
    await expect(page.locator("[data-issue-id]")).toHaveCount(1);
    await expect(issueRow(page, "Cache headers missing")).toBeVisible();
    // Saved exactly as typed.
    await page.getByRole("button", { name: "Save as a view" }).click();
    await expect(page.getByText("Opens in All issues.")).toBeVisible();
    await page.getByLabel("View name").fill("Cach");
    await page.getByRole("button", { name: "Save view" }).click();
    const link = nav(page).getByRole("region", { name: "Views" }).getByRole("link", { name: "Cach" });
    await expect(link).toHaveAttribute("href", /[?&]q=cach$/);
    expect(new URL((await link.getAttribute("href"))!, "http://x").searchParams.get("q")).toBe("cach");
    // Include archived sends the query as typed, archived only.
    const asked = page.waitForRequest((r) => r.url().includes("/search?"));
    await page.getByRole("button", { name: "Filter" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Include archived" }).click();
    await page.keyboard.press("Escape");
    const url = new URL((await asked).url());
    expect(url.searchParams.get("q")).toBe("cach");
    expect(url.searchParams.get("archived")).toBe("only");
  });

  test("below 1024px, closing the filter box drops the typed text and keeps the legend's clause (I2)", async ({ team }) => {
    const page = team.a.page;
    await page.setViewportSize({ width: 800, height: 900 });
    await openLive(page, team.issuesUrl);
    await createIssue(page, "Crash on login");
    await page.getByRole("navigation", { name: "States" }).getByRole("button", { name: /^Todo, \d+$/ }).click();
    await page.getByRole("button", { name: "Filter issues" }).click();
    await expect(bar(page)).toHaveText("state:Todo");
    await page.keyboard.press("End");
    await page.keyboard.type(" crash");
    await expect(bar(page)).toHaveText("state:Todo crash");
    await page.getByRole("button", { name: "Close the filter box" }).click();
    await expect(page.getByRole("button", { name: "Filter, 1 active" })).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBe("state:Todo");
  });

  test("assignee: suggests members", async ({ team }) => {
    const page = team.a.page;
    await openLive(page, team.issuesUrl);
    await createIssue(page, "Crash on login");
    await typeQuery(page, "assignee:");
    const list = page.getByRole("listbox");
    await expect(list).toBeVisible();
    await expect(list.getByRole("option", { name: "me" })).toBeVisible();
    // Members by name (the team's are named by their ids), written quoted when they need it.
    await expect(list.getByRole("option", { name: team.b.userId })).toBeVisible();
    await page.keyboard.type(team.b.userId.slice(0, 8));
    await page.keyboard.press("Enter");
    await expect(bar(page)).toHaveText(`assignee:${team.b.userId}`);
    // At a term's start the field names.
    await page.keyboard.type(" lab");
    await expect(page.getByRole("listbox").getByRole("option", { name: /label:/ })).toBeVisible();
  });

  test("saved search reloads its raw query string; a private one stays private until shared", async ({ team }) => {
    const { a, b } = team;
    await Promise.all([openLive(a.page, team.issuesUrl), openLive(b.page, team.issuesUrl)]);
    await createIssue(a.page, "Crash on login");
    // Saved exactly as typed: odd spacing and case included.
    const raw = "  login   State:Todo ";
    await typeQuery(a.page, raw);
    await a.page.getByRole("button", { name: "Save as a view" }).click();
    await a.page.getByLabel("View name").fill("Login triage");
    await a.page.getByRole("button", { name: "Save view" }).click();
    const views = (page: Page) => nav(page).getByRole("region", { name: "Views" });
    await expect(views(a.page).getByRole("link", { name: "Login triage" })).toBeVisible();

    // Elsewhere, then back through the view: the bar holds the raw string, and so does the URL.
    await nav(a.page).getByRole("link", { name: "All issues" }).click();
    await expect(bar(a.page)).toHaveText("");
    await views(a.page).getByRole("link", { name: "Login triage" }).click();
    await expect(bar(a.page)).toHaveText(raw);
    expect(new URL(a.page.url()).searchParams.get("q")).toBe(raw);
    await expect(views(a.page).getByRole("link", { name: "Login triage" })).toHaveAttribute("aria-current", "page");
    await a.page.reload();
    await expect(bar(a.page)).toHaveText(raw);

    // B never sees it while it is private; sharing sends it, unsharing takes it away.
    await expect(nav(b.page).getByRole("link", { name: "My issues" })).toBeVisible();
    await expect(nav(b.page).getByRole("link", { name: "Login triage" })).toHaveCount(0);
    await views(a.page).getByRole("button", { name: "Login triage: view options" }).click();
    await a.page.getByRole("menuitem", { name: "Share with the workspace" }).click();
    await expect(views(b.page).getByRole("link", { name: "Login triage" })).toBeVisible();
    await views(a.page).getByRole("button", { name: "Login triage: view options" }).click();
    await a.page.getByRole("menuitem", { name: "Make private" }).click();
    await expect(nav(b.page).getByRole("link", { name: "Login triage" })).toHaveCount(0);
    await expect(views(a.page).getByRole("link", { name: "Login triage" })).toBeVisible();
    // Deleted: gone.
    await views(a.page).getByRole("button", { name: "Login triage: view options" }).click();
    await a.page.getByRole("menuitem", { name: "Delete view" }).click();
    await expect(nav(a.page).getByRole("link", { name: "Login triage" })).toHaveCount(0);
  });

  test("an owner deletes another member's shared view only after confirming (fix round 2)", async ({ team, request }) => {
    const { a, b } = team;
    // B's member name differs from their user id, so the dialog is seen to name the member.
    await devCall(request, "POST", "member", { workspaceId: team.workspaceId, userId: b.userId, role: "member", name: "Bea Okafor" });
    await Promise.all([openLive(a.page, team.issuesUrl), openLive(b.page, team.issuesUrl)]);
    await createIssue(b.page, "Crash on login");
    await typeQuery(b.page, "crash");
    await b.page.getByRole("button", { name: "Save as a view" }).click();
    await b.page.getByLabel("View name").fill("Crashes");
    await b.page.getByRole("switch").click();
    await b.page.getByRole("button", { name: "Save view" }).click();
    const views = (page: Page) => nav(page).getByRole("region", { name: "Views" });
    await expect(views(a.page).getByRole("link", { name: /^Crashes/ })).toBeVisible();

    await views(a.page).getByRole("button", { name: "Crashes: view options" }).click();
    await a.page.getByRole("menuitem", { name: "Delete view" }).click();
    const dialog = a.page.getByRole("dialog", { name: "Delete view" });
    await expect(dialog).toContainText("shared by Bea Okafor");
    await expect(dialog).not.toContainText(b.userId);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(views(b.page).getByRole("link", { name: /^Crashes/ })).toBeVisible();
    await views(a.page).getByRole("button", { name: "Crashes: view options" }).click();
    await a.page.getByRole("menuitem", { name: "Delete view" }).click();
    await a.page.getByRole("dialog", { name: "Delete view" }).getByRole("button", { name: "Delete view" }).click();
    await expect(nav(b.page).getByRole("link", { name: /^Crashes/ })).toHaveCount(0);
    await expect(nav(a.page).getByRole("link", { name: /^Crashes/ })).toHaveCount(0);
  });

  test("Include archived shows server matches under the list, and the server's refusal in their place", async ({ team }) => {
    const page = team.a.page;
    await openLive(page, team.issuesUrl);
    await createIssue(page, "Archived login report");
    await createIssue(page, "Live login report");
    await issueRow(page, "Archived login report").click();
    await page.getByRole("button", { name: "Issue actions" }).click();
    await page.getByRole("menuitem", { name: "Archive" }).click();
    await expect(page.getByRole("main").getByRole("status").filter({ hasText: "Archived" })).toBeVisible();
    await nav(page).getByRole("link", { name: "All issues" }).click();

    await typeQuery(page, "login");
    await expect(page.locator("[data-issue-id]")).toHaveCount(1);
    await page.getByRole("button", { name: "Filter" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Include archived" }).click();
    await page.keyboard.press("Escape");
    const archived = page.getByRole("region", { name: "Archived matches" });
    await expect(archived.getByRole("link", { name: /Archived login report/ })).toBeVisible({ timeout: 15_000 });
    await expect(archived.getByRole("link", { name: /Live login report/ })).toHaveCount(0);

    // Over server search's own caps: its message where the results were; the list stays.
    await typeQuery(page, " a b c d e f g h i j k l");
    await expect(archived.getByRole("status")).toContainText("Server search allows at most 12 terms", { timeout: 15_000 });
    await expect(page.locator("[data-query]")).toHaveAttribute("data-query", "login a b c d e f g h i j k l");
  });
});

// --- Gate 3: filters return in one frame (on the perf seed) ---

/** One keystroke as the page recorded it. */
interface Keystroke {
  /** The keydown's time and the query bar's text when the list drew it. */
  at: number;
  text: string;
  /** Frames from the keystroke to the one that drew the list for its text (1: the first frame after it). */
  frames: number;
  /** Frame start times from the last frame before the keystroke to the painting frame. */
  frameTimes: number[];
  /** The first task after the painting frame (its style, layout and paint done), as nav-timing.ts ends a navigation. */
  paintedAt?: number;
}

/**
 * Test-only (an init script): a rAF loop logs every frame's start; on each keydown in the query bar it waits for the
 * first frame whose rAF callback sees the list's `data-query` equal to the bar's text. A rAF callback runs before
 * the frame's style, layout and paint, so that frame is the one that draws the filtered list.
 */
function recordKeystrokes() {
  const w = window as unknown as { __frames: number[]; __keys: Keystroke[]; __pending: { at: number; startFrame: number } | null };
  w.__frames = [];
  w.__keys = [];
  w.__pending = null;
  const loop = () => {
    const now = performance.now();
    w.__frames.push(now);
    const p = w.__pending;
    if (p !== null) {
      const text = document.querySelector(".query-bar .cm-content")?.textContent ?? "";
      const shown = document.querySelector<HTMLElement>("[data-query]")?.dataset.query;
      if (shown === text) {
        let before = w.__frames.length - 1;
        while (before > 0 && w.__frames[before]! > p.at) before--;
        const key: Keystroke = { at: p.at, text, frames: w.__frames.length - 1 - p.startFrame, frameTimes: w.__frames.slice(before) };
        w.__keys.push(key);
        w.__pending = null;
        // rAF callbacks run before the frame's style, layout and paint; a message runs once they are done.
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          channel.port1.close();
          key.paintedAt = performance.now();
        };
        channel.port2.postMessage(null);
      }
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  window.addEventListener(
    "keydown",
    (e) => {
      if ((e.target as Element | null)?.closest?.(".query-bar") == null) return;
      // The frames logged so far all started before the key: the next one is frame 1.
      w.__pending = { at: e.timeStamp, startFrame: w.__frames.length - 1 };
    },
    { capture: true },
  );
  (window as unknown as { __filigreeIdleTiming: boolean }).__filigreeIdleTiming = true;
}

const median = (v: readonly number[]) => [...v].sort((x, y) => x - y)[Math.ceil(v.length / 2) - 1]!;
const round = (ms: number) => Math.round(ms * 10) / 10;

/** Words from the perf seed's titles, typed and erased a character at a time: every intermediate query parses. */
const TYPED = ["cache", "login", "error"];
const KEYSTROKES = 60;
const MISSED_VSYNC = 1.5;
const PASS_SHARE = 0.95;
/** The list-page budget (Task 2.8): input to paint, p95. */
const LIST_P95_MS = 33;
const p95 = (v: readonly number[]) => [...v].sort((x, y) => x - y)[Math.ceil(0.95 * v.length) - 1]!;

test.describe("Gate 3: filters return in one frame", () => {
  test.describe.configure({ timeout: 3 * PERF_TIMEOUT_MS });
  test.beforeEach(perfOnly);

  /** The measured run's pass count (keystrokes painted in the first frame with no refresh missed), for the gate below. */
  let passedKeystrokes: number | null = null;
  /** The same run's input-to-paint p95, in ms. */
  let paintP95: number | null = null;

  test("60 keystrokes on the perf seed: the frame that draws each filtered list (Gate 3's numbers)", async ({ browser, request }, testInfo) => {
    const seed = perfSeed();
    const a: Person = await personAs(browser, request, seed.ownerUserId, { viewport: { width: 1280, height: 800 } });
    try {
      const page = a.page;
      await page.addInitScript(recordKeystrokes);
      await openPerf(page, `/w/${seed.slug}/issues?project=${seed.projectKey}`);
      await expect(page.locator("[data-issue-id]").first()).toBeVisible();

      // The worst first keystroke: right after the snapshot, before the idle prewarm has run, every issue it filters
      // is tokenized on demand. For information (the user's ruling leaves it unbudgeted); `chunks` says how far the
      // prewarm had got.
      const chunksBefore = await page.evaluate(() => performance.getEntriesByName("token-chunk").length);
      await bar(page).click();
      await page.keyboard.type("c");
      await page.waitForFunction(() => (window as unknown as { __keys: unknown[] }).__keys.length === 1);
      const cold = (await page.evaluate(() => (window as unknown as { __keys: Keystroke[] }).__keys[0]!))!;
      const coldMs = cold.frameTimes.at(-1)! - cold.at;
      await page.keyboard.press("Backspace");
      await expect(listQuery(page)).toHaveAttribute("data-query", "");

      // Wait for the prewarm to finish (no token chunk for a second), then measure the refresh period while idle.
      await expect
        .poll(async () => {
          const n = await page.evaluate(() => performance.getEntriesByName("token-chunk").length);
          await page.waitForTimeout(1000);
          return n === (await page.evaluate(() => performance.getEntriesByName("token-chunk").length));
        }, { timeout: 60_000 })
        .toBe(true);
      const chunks = await page.evaluate(() => performance.getEntriesByName("token-chunk").map((m) => m.duration));
      const idle = await page.evaluate(async () => {
        const w = window as unknown as { __frames: number[] };
        const from = w.__frames.length;
        await new Promise((r) => setTimeout(r, 1500));
        const f = w.__frames.slice(from);
        return f.slice(1).map((t, i) => t - f[i]!);
      });
      const period = median(idle);
      expect(period, `refresh period ${period} ms`).toBeGreaterThanOrEqual(12);
      expect(period).toBeLessThanOrEqual(21);

      await page.evaluate(() => void ((window as unknown as { __keys: unknown[] }).__keys.length = 0));
      // 60 keystrokes: type a word, erase it, the next word, a key every 150 ms (under the URL's 300 ms delay).
      const keys: string[] = [];
      for (const word of TYPED) {
        for (const ch of word) keys.push(ch);
        for (let i = 0; i < word.length; i++) keys.push("Backspace");
      }
      while (keys.length < KEYSTROKES) keys.push(...keys.slice(0, KEYSTROKES - keys.length));
      await bar(page).click();
      for (const key of keys.slice(0, KEYSTROKES)) {
        const before = await page.evaluate(() => (window as unknown as { __keys: unknown[] }).__keys.length);
        await page.keyboard.press(key);
        await page.waitForFunction((n) => {
          const keys = (window as unknown as { __keys: Keystroke[] }).__keys;
          return keys.length > n && keys[keys.length - 1]!.paintedAt !== undefined;
        }, before);
        await page.waitForTimeout(150);
      }
      const measured = await page.evaluate(() => (window as unknown as { __keys: Keystroke[] }).__keys);
      expect(measured).toHaveLength(KEYSTROKES);
      const worst = measured.map((k) => Math.max(0, ...k.frameTimes.slice(1).map((t, i) => t - k.frameTimes[i]!)));
      const ms = measured.map((k) => k.frameTimes.at(-1)! - k.at);
      // Input to after the paint (the list-page budget's measure, Task 2.8).
      const painted = measured.map((k) => k.paintedAt! - k.at);
      const passed = measured.filter((k, i) => k.frames === 1 && worst[i]! <= MISSED_VSYNC * period).length;
      const histogram: Record<string, number> = {};
      for (const k of measured) histogram[String(k.frames)] = (histogram[String(k.frames)] ?? 0) + 1;
      const result = {
        refreshMs: round(period),
        passed,
        of: measured.length,
        firstFrameRuleMet: passed >= Math.ceil(PASS_SHARE * KEYSTROKES),
        framesHistogram: histogram,
        worstIntervalMaxMs: round(Math.max(...worst)),
        inputToFrameStartMs: { median: round(median(ms)), max: round(Math.max(...ms)) },
        inputToPaintMs: { median: round(median(painted)), p95: round(p95(painted)), max: round(Math.max(...painted)) },
        coldFirstKeystroke: { ms: round(coldMs), frames: cold.frames, tokenChunksDoneBefore: chunksBefore },
        prewarm: { chunks: chunks.length, chunkMedianMs: round(median(chunks)), chunkMaxMs: round(Math.max(...chunks)) },
        late: measured
          .map((k, i) => ({ k, i }))
          .filter(({ k, i }) => k.frames !== 1 || worst[i]! > MISSED_VSYNC * period)
          .map(({ k, i }) => `"${k.text}": ${k.frames} frame(s), worst interval ${round(worst[i]!)} ms, ${round(ms[i]!)} ms`),
      };
      writeFileSync(testInfo.outputPath("filter-frames.json"), JSON.stringify(result, null, 2));
      await testInfo.attach("filter-frames.json", { body: JSON.stringify(result, null, 2), contentType: "application/json" });
      console.log(`filter frames: ${JSON.stringify(result)}`);
      passedKeystrokes = passed;
      paintP95 = p95(painted);
    } finally {
      await a.context.close();
    }
  });

  // Gate 3. The user's ruling of 2026-12-15 ("optimise, then fall back"): after one optimisation pass the first-frame
  // rule (2.8's frame definition, 57 of 60) still missed locally (51-53 of 60: every list is committed before the
  // next frame, but 7-9 of those frames start more than 1.5 refreshes late), so the assertion is the list-page
  // budget instead: 33 ms p95 from the keystroke to after the frame that paints the filtered list, over the same 60
  // keystrokes. The frame counts are still measured and logged above (filter-frames.json), for information.
  test("typing a filter updates the list within the list-page budget (33 ms p95)", () => {
    expect(passedKeystrokes, "frames passing the first-frame rule (information only)").not.toBeNull();
    expect(paintP95).not.toBeNull();
    expect(paintP95!).toBeLessThanOrEqual(LIST_P95_MS);
  });

  test("the idle prewarm steps on a phone (measured, not budgeted)", async ({ browser, request }, testInfo) => {
    const seed = perfSeed();
    const a = await personAs(browser, request, seed.ownerUserId, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
    try {
      const page = a.page;
      // A mid-range phone: Chrome DevTools' "4x slowdown" of this machine's CPU.
      const cdp = await a.context.newCDPSession(page);
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      await page.addInitScript(() => void ((window as unknown as { __filigreeIdleTiming: boolean }).__filigreeIdleTiming = true));
      await openPerf(page, `/w/${seed.slug}/issues?project=${seed.projectKey}`);
      // Until the list views and the tokens are prepared: no idle step for two seconds.
      const count = () => page.evaluate(() => performance.getEntriesByName("prewarm-step").length + performance.getEntriesByName("token-chunk").length);
      await expect
        .poll(async () => {
          const n = await count();
          await page.waitForTimeout(2000);
          return n > 0 && n === (await count());
        }, { timeout: 120_000 })
        .toBe(true);
      const read = (name: string) => page.evaluate((n) => performance.getEntriesByName(n).map((m) => m.duration), name);
      const steps = await read("prewarm-step");
      const chunks = await read("token-chunk");
      const result = {
        cpuSlowdown: 4,
        prewarmStep: { count: steps.length, medianMs: round(median(steps)), p95Ms: round(p95(steps)), maxMs: round(Math.max(...steps)) },
        tokenChunk: { count: chunks.length, medianMs: round(median(chunks)), p95Ms: round(p95(chunks)), maxMs: round(Math.max(...chunks)) },
      };
      writeFileSync(testInfo.outputPath("phone-prewarm.json"), JSON.stringify(result, null, 2));
      console.log(`phone prewarm: ${JSON.stringify(result)}`);
      expect(steps.length).toBeGreaterThan(0);
      expect(chunks.length).toBeGreaterThan(0);
    } finally {
      await a.context.close();
    }
  });
});
