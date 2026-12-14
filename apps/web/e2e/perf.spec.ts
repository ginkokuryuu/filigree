// Task 2.8, on the `perf` seed (10,000 issues in one project): every page change appears fast and makes no HTTP
// request. The app marks `nav-start` on the input that navigates and `nav-end` in the first task after the frame
// that draws the destination route's commit, with the number of frames since the click (src/perf/nav-timing.ts).
// This drives 123 navigations (a row, a sidebar link, the breadcrumb, Esc back, J then Enter, the palette, the
// Inbox), discards the first 3 as warm-up and gates the other 120, 60 of each kind (controller ruling, so a p95 is
// a real percentile), by kind (the user's rulings of 2026-12-14):
//   - to an issue page or the Inbox: the new page is painted in the first frame after the click, no frame skipped
//     (frames = 1), for every one of the 60; the milliseconds are recorded for information;
//   - to a list page, and from the palette to an issue: p95 ≤ 33 ms (two frames), on this 10,000-issue seed.
//
// Settings is not among the navigations (controller ruling): Settings → Members renders from local data in its
// navigation frame and asks the server for its pending invites only after the page is shown, so that request does
// not sit between the click and the page. It is allowed, and left out of this zero-request run.
//
// Runs as its own Playwright project (`perf`, playwright.config.ts): after every other spec, one worker, no
// retries, repeated `PERF_REPEAT` times. Each run writes its numbers to `nav-timings.json` in its output folder.
import { writeFileSync } from "node:fs";
import type { Page, Request } from "@playwright/test";
import { expect, openPerf, PERF_TIMEOUT_MS, perfSeed, personAs, SEED_AVATAR_HOST, test, type Person } from "./fixtures";

/** Navigations discarded before measuring, then measured: 60 of each kind (controller ruling), so p95 is a percentile. */
const WARM_UP = 3;
const PER_KIND = 60;
const MEASURED = 2 * PER_KIND;
/** The kinds and their budgets (the user's rulings of 2026-12-14). */
type Kind = "issue or Inbox" | "list or palette";
/** Issue pages and the Inbox: painted in the first frame after the click. */
const ISSUE_FRAMES = 1;
/** Lists and palette → issue: p95 in milliseconds. */
const LIST_P95_MS = 33;

/** The 95th percentile by nearest rank: of 60 values, the 57th smallest. */
function p95(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1]!;
}

/** What the page looked like when `nav-end` was marked (recorded by the init script below). */
interface NavEnd {
  path: string;
  heading: string | null;
  /** Whether a dialog (the palette) was still on screen. */
  dialog: boolean;
  /** Frames from the click to the frame that drew the destination (`nav-end`'s detail); 1 is the first frame. */
  frames: number | null;
}

/**
 * Records, as each `nav-end` mark is made, the URL and the page's heading: the proof that the measure ends
 * on the destination, not on the page it left. Test-only; it wraps `performance.mark`.
 */
function recordNavEnds() {
  const w = window as unknown as { __navEnds: NavEnd[] };
  w.__navEnds = [];
  const mark = performance.mark.bind(performance);
  performance.mark = (name: string, options?: PerformanceMarkOptions) => {
    const entry = mark(name, options);
    if (name === "nav-end") {
      w.__navEnds.push({
        path: location.pathname + location.search,
        heading: document.querySelector("main h1")?.textContent ?? null,
        // On screen: the palette may still be mounted, hidden, until the task after the frame.
        dialog: [...document.querySelectorAll("[role=dialog]")].some((d) => d.getClientRects().length > 0),
        frames: (options?.detail as { frames?: number } | undefined)?.frames ?? null,
      });
    }
    return entry;
  };
}

interface Run {
  /** Each navigation: what it was, where it went, its `nav` measure, and the page at `nav-end`. */
  navs: { name: string; kind: Kind; path: string; heading: string; ms: number; atEnd: NavEnd }[];
  /** Non-WebSocket requests made from the first measured navigation's start to the last one's settling. */
  requests: { type: string; url: string }[];
}

const nav = (page: Page) => page.getByRole("navigation", { name: "Workspace" });
const rows = (page: Page) => page.locator("[data-issue-id]");

/** Drives the navigations and collects their measures and the requests made meanwhile. */
async function drive(a: Person): Promise<Run> {
  const seed = perfSeed();
  const page = a.page;
  const projectUrl = `/w/${seed.slug}/issues?project=${seed.projectKey}`;
  await page.addInitScript(recordNavEnds);
  await openPerf(page, projectUrl);
  await expect(rows(page).first()).toBeVisible();
  const projectName = (await page.getByRole("heading", { level: 1 }).innerText()).trim();

  const counting = { on: false };
  const requests: Run["requests"] = [];
  const onRequest = (r: Request) => {
    if (counting.on && r.resourceType() !== "websocket") requests.push({ type: r.resourceType(), url: `${r.method()} ${r.url()}` });
  };
  page.on("request", onRequest);

  /** Waits for the destination, then returns its path and heading. */
  const arrive = async (path: RegExp) => {
    await expect(page).toHaveURL(path);
    const heading = page.getByRole("main").getByRole("heading", { level: 1 }).first();
    await expect(heading).toBeVisible();
    return { path: new URL(page.url()).pathname + new URL(page.url()).search, heading: (await heading.textContent()) ?? "" };
  };
  const issuePath = /\/issue\/[^/?]+$/;
  const listPath = new RegExp(`/w/${seed.slug}/issues\\?project=${seed.projectKey}$`);

  // The keys the palette opens, one per cycle (the project list's first rows when the run starts).
  const keys: string[] = [];
  for (let i = 0; i < 12; i++) keys.push((await rows(page).nth(i).getByRole("link").getAttribute("aria-label"))!.split(" ")[0]!);

  // From the project list, one cycle of twelve navigations that alternate the two kinds (an issue page or the
  // Inbox, then a list or the palette), so each kind gets the same number; rows are chosen anew each cycle.
  const rowClick = (round: number) => async () => {
    await rows(page)
      .nth(1 + (round % 8))
      .getByRole("link")
      .click();
    return issuePath;
  };
  const jEnter = async () => {
    await page.keyboard.press("j");
    await expect(rows(page).first().getByRole("link")).toBeFocused();
    await page.keyboard.press("Enter");
    return issuePath;
  };
  const toInbox = async () => {
    await nav(page).getByRole("link", { name: /^Inbox/ }).click();
    return new RegExp(`/w/${seed.slug}/inbox$`);
  };
  const cycle: { name: string; kind: Kind; go: (round: number) => Promise<RegExp> }[] = [
    { name: "row click → issue", kind: "issue or Inbox", go: (round) => rowClick(round)() },
    {
      name: "breadcrumb → project list",
      kind: "list or palette",
      go: async () => {
        await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link").click();
        return listPath;
      },
    },
    { name: "J, Enter → issue", kind: "issue or Inbox", go: jEnter },
    {
      name: "Esc → back to the list",
      kind: "list or palette",
      go: async () => {
        await page.keyboard.press("Escape");
        return listPath;
      },
    },
    { name: "sidebar → Inbox", kind: "issue or Inbox", go: toInbox },
    {
      name: "sidebar → My issues",
      kind: "list or palette",
      go: async () => {
        await nav(page).getByRole("link", { name: "My issues" }).click();
        return new RegExp(`/w/${seed.slug}/my-issues$`);
      },
    },
    { name: "My issues row click → issue", kind: "issue or Inbox", go: (round) => rowClick(round + 3)() },
    {
      name: "palette → issue",
      kind: "list or palette",
      go: async (round) => {
        // Another issue's key; typing it in the palette is not a navigation, its Enter is.
        const key = keys[round % keys.length]!;
        await page.keyboard.press("ControlOrMeta+k");
        const palette = page.getByRole("dialog");
        await expect(palette).toBeVisible();
        await page.keyboard.type(key);
        await expect(palette.getByRole("option").first()).toContainText(key);
        await page.keyboard.press("Enter");
        return new RegExp(`/issue/${key}$`);
      },
    },
    { name: "sidebar → Inbox", kind: "issue or Inbox", go: toInbox },
    {
      name: "sidebar → All issues",
      kind: "list or palette",
      go: async () => {
        await nav(page).getByRole("link", { name: "All issues" }).click();
        return new RegExp(`/w/${seed.slug}/issues$`);
      },
    },
    { name: "All issues J, Enter → issue", kind: "issue or Inbox", go: jEnter },
    {
      name: "sidebar → project list",
      kind: "list or palette",
      go: async () => {
        await nav(page).getByRole("link", { name: new RegExp(`^${seed.projectKey}\\b`) }).click();
        return listPath;
      },
    },
  ];

  const navs: Run["navs"] = [];
  for (let i = 0; i < WARM_UP + MEASURED; i++) {
    const step = cycle[i % cycle.length]!;
    if (i === WARM_UP) counting.on = true;
    // The test waits for the measure from inside the page, set up before the navigation, so none of its own
    // checks (which run in the page) land between the click and the frame it measures.
    await page.evaluate(() => {
      const w = window as unknown as { __nextNav: Promise<void> };
      w.__nextNav = new Promise((resolve) => {
        const seen = performance.getEntriesByName("nav", "measure").length;
        const observer = new PerformanceObserver(() => {
          if (performance.getEntriesByName("nav", "measure").length === seen) return;
          observer.disconnect();
          resolve();
        });
        observer.observe({ type: "measure" });
      });
    });
    const path = await step.go(Math.floor(i / cycle.length));
    await page.evaluate(() => (window as unknown as { __nextNav: Promise<void> }).__nextNav);
    const at = await arrive(path);
    expect(await page.evaluate(() => performance.getEntriesByName("nav", "measure").length)).toBe(i + 1);
    navs.push({ name: step.name, kind: step.kind, ...at, ms: 0, atEnd: { path: "", heading: null, dialog: false, frames: null } });
  }
  // Anything a measured navigation started has had time to go out.
  await page.waitForTimeout(500);
  counting.on = false;
  page.off("request", onRequest);

  const measures = await page.evaluate(() => performance.getEntriesByName("nav", "measure").map((m) => m.duration));
  const ends = await page.evaluate(() => (window as unknown as { __navEnds: NavEnd[] }).__navEnds);
  expect(measures).toHaveLength(navs.length);
  expect(ends).toHaveLength(navs.length);
  navs.forEach((n, i) => {
    n.ms = measures[i]!;
    n.atEnd = ends[i]!;
  });
  expect(projectName).not.toBe("");
  return { navs, requests };
}

interface Timings {
  repeat: number;
  /** Issue pages and the Inbox: each navigation's frames (the gate) and milliseconds (for information). */
  issue: { frames: number[]; framesHistogram: Record<string, number>; medianMs: number; p95Ms: number; ms: number[] };
  /** Lists and palette → issue: the milliseconds (the gate is their p95). */
  list: { medianMs: number; p95Ms: number; maxMs: number; ms: number[] };
  /** All 120 measured, in order. */
  navigations: string[];
  warmUp: string[];
}

const median = (values: readonly number[]) => [...values].sort((a, b) => a - b)[Math.ceil(values.length / 2) - 1]!;

test.describe("click to new page", () => {
  // Not serial: each test reads the one run `beforeAll` made (one worker), so a failing one skips none of the others.
  // 123 navigations on 10,000 issues: about 15 s locally.
  test.describe.configure({ timeout: 3 * PERF_TIMEOUT_MS });

  let run: Run | null = null;
  let timings: Timings | null = null;

  test.beforeAll(async ({ browser, playwright }, testInfo) => {
    const request = await playwright.request.newContext();
    const a = await personAs(browser, request, perfSeed().ownerUserId, { viewport: { width: 1280, height: 800 } });
    try {
      run = await drive(a);
    } finally {
      await a.context.close();
      await request.dispose();
    }
    // Written before any test can fail, so every run's numbers are kept (CI prints them: ci.yml).
    const measured = run.navs.slice(WARM_UP);
    const round = (ms: number) => Math.round(ms * 10) / 10;
    const issue = measured.filter((n) => n.kind === "issue or Inbox");
    const list = measured.filter((n) => n.kind === "list or palette");
    const issueMs = issue.map((n) => round(n.ms));
    const listMs = list.map((n) => round(n.ms));
    const frames = issue.map((n) => n.atEnd.frames ?? -1);
    const framesHistogram: Record<string, number> = {};
    for (const f of frames) framesHistogram[String(f)] = (framesHistogram[String(f)] ?? 0) + 1;
    timings = {
      repeat: testInfo.repeatEachIndex,
      issue: { frames, framesHistogram, medianMs: median(issueMs), p95Ms: p95(issueMs), ms: issueMs },
      list: { medianMs: median(listMs), p95Ms: p95(listMs), maxMs: Math.max(...listMs), ms: listMs },
      navigations: measured.map((n) => `${n.name}: ${n.ms.toFixed(1)} ms, ${n.atEnd.frames} frame(s)`),
      warmUp: run.navs.slice(0, WARM_UP).map((n) => `${n.name}: ${n.ms.toFixed(1)} ms`),
    };
    writeFileSync(testInfo.outputPath("nav-timings.json"), JSON.stringify(timings, null, 2));
    const t = timings;
    console.log(
      `nav (repeat ${t.repeat}): issue or Inbox frames ${JSON.stringify(t.issue.framesHistogram)}, ${t.issue.medianMs}/${t.issue.p95Ms} ms median/p95; list or palette ${t.list.medianMs}/${t.list.p95Ms}/${t.list.maxMs} ms median/p95/max`,
    );
  });

  test("every navigation's measure ends on its destination", () => {
    for (const n of run!.navs) {
      // The destination's path and heading, and no palette left on screen over it.
      expect({ path: n.atEnd.path, heading: n.atEnd.heading, dialog: n.atEnd.dialog }, n.name).toEqual({ path: n.path, heading: n.heading, dialog: false });
    }
  });

  test("no HTTP request between click and new page", () => {
    // The seed's avatars are the one exception (accepted by the controller): `<img>`s of the seed's picture host,
    // which the page never waits for. The host does not exist and the test answers it 404 (fixtures.ts), and
    // Playwright's routing turns the HTTP cache off, so a picture first shown during the run asks once (the app
    // remembers failed pictures for the tab). Every other request counts: the API, the app's own files and images,
    // and any other site's.
    const avatars = run!.requests.filter((r) => r.type === "image" && r.url.startsWith(`GET ${SEED_AVATAR_HOST}`));
    const others = run!.requests.filter((r) => !avatars.includes(r));
    test.info().annotations.push({ type: "seed avatar requests (not counted)", description: String(avatars.length) });
    expect(others.map((r) => `${r.type} ${r.url}`)).toEqual([]);
  });

  test("an issue page or the Inbox is painted in the first frame after the click", async () => {
    const { frames, framesHistogram } = timings!.issue;
    expect(frames).toHaveLength(PER_KIND);
    await test.info().attach("nav-timings.json", { body: JSON.stringify(timings, null, 2), contentType: "application/json" });
    const late = run!.navs
      .slice(WARM_UP)
      .filter((n) => n.kind === "issue or Inbox" && n.atEnd.frames !== ISSUE_FRAMES)
      .map((n) => `${n.name}: ${n.atEnd.frames} frames, ${n.ms.toFixed(1)} ms`);
    expect(late, `frames: ${JSON.stringify(framesHistogram)}`).toEqual([]);
  });

  test(`a list page or palette → issue: p95 ≤ ${LIST_P95_MS} ms`, async () => {
    const { p95Ms, ms } = timings!.list;
    expect(ms).toHaveLength(PER_KIND);
    expect(p95Ms, `list or palette: p95 ${p95Ms} ms over ${ms.join(", ")}`).toBeLessThanOrEqual(LIST_P95_MS);
  });
});
