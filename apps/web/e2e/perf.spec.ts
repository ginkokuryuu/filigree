// Task 2.8, on the `perf` seed (10,000 issues in one project): every page change appears fast and makes no HTTP
// request. The app marks `nav-start` on the input that navigates and `nav-end` in the first task after the frame
// that draws the destination route's commit, with the number of frames since the click (src/perf/nav-timing.ts).
// This drives 123 navigations (a row, a sidebar link, the breadcrumb, Esc back, J then Enter, the palette, the
// Inbox), discards the first 3 as warm-up and gates the other 120, 60 of each kind (controller ruling, so a p95 is
// a real percentile), by kind (the user's rulings of 2026-12-14):
//   - to an issue page or the Inbox: the new page is painted in the first frame after the click, with no frame
//     skipped, for at least 95% of the 60 (57): (a) the app's own count (`nav-end`'s `detail.frames`) is 1, and (b) no frame
//     interval from the frame before the click to the frame that painted the page is longer than 1.5 refresh
//     periods (a longer one means the main thread missed a vsync). The refresh period is the median frame interval
//     over the warm-up, from a rAF loop this test adds to the page (never the app's own code). The milliseconds,
//     the worst interval and the missed refreshes are recorded for information. The 95% is the controller's documented
//     fallback: locally (Ryzen 5 5600H, 10 runs plus 7 re-runs, 1,020 navigations) every one met (a), and 15 (1.5%,
//     at most 2 in a run of 60) missed (b), all J+Enter to an issue, with worst intervals of 26.5-29.6 ms against a
//     limit of 26.1-26.5 ms (headless Chromium's refresh period here is about 17.5 ms);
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
/** Issue pages and the Inbox: painted in the first frame after the click, and no frame interval over 1.5 refreshes. */
const ISSUE_FRAMES = 1;
const MISSED_VSYNC = 1.5;
/** The share of them that must pass (the controller's documented fallback from "all": see the header). */
const ISSUE_PASS_SHARE = 0.95;
/** Lists and palette → issue: p95 in milliseconds. */
const LIST_P95_MS = 33;
/**
 * The refresh period the "no refresh missed" rule is judged against must be a real display's: about 16.7 ms at
 * 60 Hz (headless Chromium measured 17.6 ms locally). A runner throttled to 30 Hz would measure 33 ms and let
 * every issue navigation under 50 ms pass, so a period outside this range fails the gate instead (final review
 * 2026-12-14).
 */
const PERIOD_MIN_MS = 12;
const PERIOD_MAX_MS = 21;

/** Fails loudly when the measured refresh period is not a plausible display's. */
function expectPlausiblePeriod(periodMs: number): void {
  expect(
    periodMs >= PERIOD_MIN_MS && periodMs <= PERIOD_MAX_MS,
    `measured refresh period ${periodMs} ms is outside ${PERIOD_MIN_MS}–${PERIOD_MAX_MS} ms: the frame rule would be judged against a throttled or broken frame clock`,
  ).toBe(true);
}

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
  /** The navigation's start (the input event's time) and the frames' times, from the last before it to the painting one. */
  eventTime: number | null;
  frameTimes: number[];
}

/**
 * Records, as each `nav-end` mark is made, the URL and the page's heading: the proof that the measure ends
 * on the destination, not on the page it left. Test-only; it wraps `performance.mark`.
 */
function recordNavEnds() {
  const w = window as unknown as { __navEnds: NavEnd[]; __frameLog: number[] };
  w.__navEnds = [];
  // The test's own frame clock: one rAF a frame, recording when each frame's callbacks run. A frame that starts
  // late (the main thread was busy past a vsync) shows as a long interval.
  const log: number[] = (w.__frameLog = []);
  const loop = () => {
    log.push(performance.now());
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  const mark = performance.mark.bind(performance);
  performance.mark = (name: string, options?: PerformanceMarkOptions) => {
    // `nav-start` is still there: `nav-end` is marked before the measure clears both.
    const eventTime = name === "nav-end" ? (performance.getEntriesByName("nav-start", "mark")[0]?.startTime ?? null) : null;
    const entry = mark(name, options);
    if (name === "nav-end") {
      // The painting frame is the last one logged: `nav-end` runs in the task right after it.
      let before = log.length - 1;
      while (before > 0 && eventTime !== null && log[before]! > eventTime) before--;
      w.__navEnds.push({
        eventTime,
        frameTimes: log.slice(before),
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
  /** The frame intervals logged during the warm-up (ms): their median is the refresh period. */
  warmUpIntervals: number[];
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
  let warmUpIntervals: number[] = [];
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
    navs.push({
      name: step.name,
      kind: step.kind,
      ...at,
      ms: 0,
      atEnd: { path: "", heading: null, dialog: false, frames: null, eventTime: null, frameTimes: [] },
    });
    // The refresh period: the median frame interval while the warm-up ran.
    if (i === WARM_UP - 1) {
      const log = await page.evaluate(() => (window as unknown as { __frameLog: number[] }).__frameLog);
      warmUpIntervals = log.slice(1).map((t, j) => t - log[j]!);
    }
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
  return { navs, requests, warmUpIntervals };
}

interface Timings {
  repeat: number;
  /** The refresh period (median warm-up frame interval) and the warm-up intervals' spread, in ms. */
  refresh: { periodMs: number; intervalsP5: number; intervalsP95: number; count: number };
  /**
   * Issue pages and the Inbox, per navigation: frames (gate a), the worst frame interval from the frame before the
   * click to the painting frame and the refreshes missed (gate b), and the milliseconds (for information).
   */
  issue: {
    frames: number[];
    framesHistogram: Record<string, number>;
    worstIntervalMs: number[];
    missed: number[];
    missedHistogram: Record<string, number>;
    passed: number;
    medianMs: number;
    p95Ms: number;
    ms: number[];
  };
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
  let refreshPeriod = 0;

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
    const histogram = (values: readonly number[]) => {
      const out: Record<string, number> = {};
      for (const v of values) out[String(v)] = (out[String(v)] ?? 0) + 1;
      return out;
    };
    const period = median(run.warmUpIntervals);
    const sortedWarm = [...run.warmUpIntervals].sort((x, y) => x - y);
    const frames = issue.map((n) => n.atEnd.frames ?? -1);
    const intervalsOf = (n: Run["navs"][number]) => n.atEnd.frameTimes.slice(1).map((t, j) => t - n.atEnd.frameTimes[j]!);
    const worstIntervalMs = issue.map((n) => round(Math.max(0, ...intervalsOf(n))));
    // An interval over 1.5 periods missed at least one refresh: as many as it spans beyond the first.
    const missed = issue.map((n) =>
      intervalsOf(n).reduce((sum, iv) => sum + (iv > MISSED_VSYNC * period ? Math.max(1, Math.round(iv / period) - 1) : 0), 0),
    );
    const passed = issue.filter((n, j) => frames[j] === ISSUE_FRAMES && worstIntervalMs[j]! <= MISSED_VSYNC * period).length;
    refreshPeriod = period;
    timings = {
      repeat: testInfo.repeatEachIndex,
      refresh: {
        periodMs: round(period),
        intervalsP5: round(sortedWarm[Math.floor(sortedWarm.length * 0.05)] ?? 0),
        intervalsP95: round(sortedWarm[Math.ceil(sortedWarm.length * 0.95) - 1] ?? 0),
        count: sortedWarm.length,
      },
      issue: {
        frames,
        framesHistogram: histogram(frames),
        worstIntervalMs,
        missed,
        missedHistogram: histogram(missed),
        passed,
        medianMs: median(issueMs),
        p95Ms: p95(issueMs),
        ms: issueMs,
      },
      list: { medianMs: median(listMs), p95Ms: p95(listMs), maxMs: Math.max(...listMs), ms: listMs },
      navigations: measured.map((n) => {
        const worst = Math.max(0, ...intervalsOf(n));
        return `${n.name}: ${n.ms.toFixed(1)} ms, ${n.atEnd.frames} frame(s), worst interval ${worst.toFixed(1)} ms`;
      }),
      warmUp: run.navs.slice(0, WARM_UP).map((n) => `${n.name}: ${n.ms.toFixed(1)} ms`),
    };
    writeFileSync(testInfo.outputPath("nav-timings.json"), JSON.stringify(timings, null, 2));
    const t = timings;
    console.log(
      `nav (repeat ${t.repeat}): refresh ${t.refresh.periodMs} ms (p5-p95 ${t.refresh.intervalsP5}-${t.refresh.intervalsP95}); issue or Inbox ${t.issue.passed}/${t.issue.frames.length} pass, frames ${JSON.stringify(t.issue.framesHistogram)}, missed ${JSON.stringify(t.issue.missedHistogram)}, worst interval max ${Math.max(...t.issue.worstIntervalMs)}, ${t.issue.medianMs}/${t.issue.p95Ms} ms median/p95; list or palette ${t.list.medianMs}/${t.list.p95Ms}/${t.list.maxMs} ms median/p95/max`,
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
    // Task 4.1: `DeferredIssueActivity` loads `/history` on demand after first paint (`useAfterFirstPaint`) for
    // issues edited after creation (an earlier spec on the shared `perf` workspace may edit one). Like Settings'
    // invites, it runs after the page is shown, never between click and paint.
    const history = run!.requests.filter((r) => r.type === "fetch" && /^GET .+\/api\/w\/[^/]+\/issues\/[^/]+\/history(?:\?|$)/.test(r.url));
    const others = run!.requests.filter((r) => !avatars.includes(r) && !history.includes(r));
    test.info().annotations.push({ type: "seed avatar requests (not counted)", description: String(avatars.length) });
    test.info().annotations.push({ type: "after-paint history requests (not counted)", description: String(history.length) });
    expect(others.map((r) => `${r.type} ${r.url}`)).toEqual([]);
  });

  test("the measured refresh period is a real display's", () => {
    expectPlausiblePeriod(timings!.refresh.periodMs);
  });

  test("an issue page or the Inbox is painted in the first frame after the click, with no refresh missed (95%)", async () => {
    // The rule below is only as good as the period it is judged against.
    expectPlausiblePeriod(timings!.refresh.periodMs);
    const { frames, framesHistogram, missedHistogram, worstIntervalMs } = timings!.issue;
    expect(frames).toHaveLength(PER_KIND);
    await test.info().attach("nav-timings.json", { body: JSON.stringify(timings, null, 2), contentType: "application/json" });
    const limit = MISSED_VSYNC * refreshPeriod;
    const late = run!.navs
      .slice(WARM_UP)
      .filter((n) => n.kind === "issue or Inbox")
      .map((n, j) => ({ n, frames: frames[j]!, worst: worstIntervalMs[j]! }))
      .filter(({ frames: f, worst }) => f !== ISSUE_FRAMES || worst > limit)
      .map(({ n, frames: f, worst }) => `${n.name}: ${f} frame(s), worst interval ${worst} ms (limit ${limit.toFixed(1)}), ${n.ms.toFixed(1)} ms`);
    const allowed = PER_KIND - Math.ceil(ISSUE_PASS_SHARE * PER_KIND);
    expect(late.length, `refresh ${refreshPeriod.toFixed(2)} ms; frames ${JSON.stringify(framesHistogram)}; missed ${JSON.stringify(missedHistogram)}; late: ${late.join("; ")}`).toBeLessThanOrEqual(allowed);
  });

  test(`a list page or palette → issue: p95 ≤ ${LIST_P95_MS} ms`, async () => {
    const { p95Ms, ms } = timings!.list;
    expect(ms).toHaveLength(PER_KIND);
    expect(p95Ms, `list or palette: p95 ${p95Ms} ms over ${ms.join(", ")}`).toBeLessThanOrEqual(LIST_P95_MS);
  });
});
