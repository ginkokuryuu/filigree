// Task 2.8, on the `perf` seed (10,000 issues in one project): every page change appears fast and makes no HTTP
// request. The app marks `nav-start` on the pointerdown or keydown that navigates and `nav-end` in the first task
// after the frame that draws the destination route's commit (src/perf/nav-timing.ts), and measures `nav` between
// them. This drives 23 navigations (a row, a sidebar link, the breadcrumb, Esc back, J then Enter, the palette, the
// Inbox), discards the first 3 as warm-up and gates the other 20 by kind (the user's ruling, 2026-12-14):
//   - to an issue page or the Inbox: p95 ≤ 16 ms (one frame);
//   - to a list page, and from the palette to an issue: p95 ≤ 33 ms (two frames), on this 10,000-issue seed.
// With fewer than 20 values a kind's nearest-rank p95 is its maximum.
//
// Settings is not among the navigations: Settings → Members asks the server for its pending invites when it
// opens (server-only data the page renders around), so it is a page that fetches by design.
//
// Runs as its own Playwright project (`perf`, playwright.config.ts): after every other spec, one worker, no
// retries, repeated `PERF_REPEAT` times. Each run writes its numbers to `nav-timings.json` in its output folder.
import { writeFileSync } from "node:fs";
import type { Page, Request } from "@playwright/test";
import { expect, openPerf, PERF_TIMEOUT_MS, perfSeed, personAs, SEED_AVATAR_HOST, test, type Person } from "./fixtures";

/** Navigations discarded before measuring, then measured. */
const WARM_UP = 3;
const MEASURED = 20;
/** The budgets (user ruling, 2026-12-14): one frame to an issue page or the Inbox, two to a list or from the palette. */
type Kind = "issue or Inbox" | "list or palette";
const BUDGET_MS: Record<Kind, number> = { "issue or Inbox": 16, "list or palette": 33 };

/** The 95th percentile by nearest rank: of 20 values, the 19th smallest; of fewer than 20, the largest. */
function p95(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1]!;
}

/** What the page looked like when `nav-end` was marked (recorded by the init script below). */
interface NavEnd {
  path: string;
  heading: string | null;
  /** Whether a dialog (the palette) was still open. */
  dialog: boolean;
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
        dialog: document.querySelector("[role=dialog]") !== null,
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

  // From the project list, one cycle of nine navigations; the list rows are chosen anew each cycle.
  const cycle: { name: string; kind: Kind; go: (round: number) => Promise<RegExp> }[] = [
    {
      name: "row click → issue",
      kind: "issue or Inbox",
      go: async (round) => {
        await rows(page)
          .nth(2 + round * 3)
          .getByRole("link")
          .click();
        return issuePath;
      },
    },
    {
      name: "Esc → back to the list",
      kind: "list or palette",
      go: async () => {
        await page.keyboard.press("Escape");
        return listPath;
      },
    },
    {
      name: "J, Enter → issue",
      kind: "issue or Inbox",
      go: async () => {
        await page.keyboard.press("j");
        await expect(rows(page).first().getByRole("link")).toBeFocused();
        await page.keyboard.press("Enter");
        return issuePath;
      },
    },
    {
      name: "breadcrumb → project list",
      kind: "list or palette",
      go: async () => {
        await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link").click();
        return listPath;
      },
    },
    {
      name: "sidebar → Inbox",
      kind: "issue or Inbox",
      go: async () => {
        await nav(page).getByRole("link", { name: /^Inbox/ }).click();
        return new RegExp(`/w/${seed.slug}/inbox$`);
      },
    },
    {
      name: "sidebar → My issues",
      kind: "list or palette",
      go: async () => {
        await nav(page).getByRole("link", { name: "My issues" }).click();
        return new RegExp(`/w/${seed.slug}/my-issues$`);
      },
    },
    {
      name: "sidebar → All issues",
      kind: "list or palette",
      go: async () => {
        await nav(page).getByRole("link", { name: "All issues" }).click();
        return new RegExp(`/w/${seed.slug}/issues$`);
      },
    },
    {
      name: "palette → issue",
      kind: "list or palette",
      go: async (round) => {
        // The key of a row on screen; typing it in the palette is not a navigation, its Enter is.
        const label = (await rows(page).nth(5 + round).getByRole("link").getAttribute("aria-label"))!;
        const key = label.split(" ")[0]!;
        await page.keyboard.press("ControlOrMeta+k");
        const palette = page.getByRole("dialog");
        await expect(palette).toBeVisible();
        await page.keyboard.type(key);
        await expect(palette.getByRole("option").first()).toContainText(key);
        await page.keyboard.press("Enter");
        return new RegExp(`/issue/${key}$`);
      },
    },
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
    navs.push({ name: step.name, kind: step.kind, ...at, ms: 0, atEnd: { path: "", heading: null, dialog: false } });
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
  /** Per kind: its p95, its budget and its values, in order. */
  kinds: Record<Kind, { p95: number; budget: number; values: number[] }>;
  /** All 20 measured, in order (as before the split, for comparison). */
  p95: number;
  values: number[];
  navigations: string[];
  warmUp: string[];
}

test.describe("click to new page", () => {
  // Not serial: each test reads the one run `beforeAll` made (one worker), so a failing one skips none of the others.
  test.describe.configure({ timeout: PERF_TIMEOUT_MS });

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
    const kindOf = (kind: Kind) => {
      const values = measured.filter((n) => n.kind === kind).map((n) => round(n.ms));
      return { p95: p95(values), budget: BUDGET_MS[kind], values };
    };
    const values = measured.map((n) => round(n.ms));
    timings = {
      repeat: testInfo.repeatEachIndex,
      kinds: { "issue or Inbox": kindOf("issue or Inbox"), "list or palette": kindOf("list or palette") },
      p95: p95(values),
      values,
      navigations: measured.map((n) => `${n.name}: ${n.ms.toFixed(1)} ms`),
      warmUp: run.navs.slice(0, WARM_UP).map((n) => `${n.name}: ${n.ms.toFixed(1)} ms`),
    };
    writeFileSync(testInfo.outputPath("nav-timings.json"), JSON.stringify(timings, null, 2));
    const k = timings.kinds;
    console.log(
      `nav p95 (repeat ${timings.repeat}): issue or Inbox ${k["issue or Inbox"].p95} ms, list or palette ${k["list or palette"].p95} ms, all ${timings.p95} ms: ${values.join(", ")}`,
    );
  });

  test("every navigation's measure ends on its destination", () => {
    for (const n of run!.navs) {
      // The destination's path and heading, and no palette left open over it.
      expect(n.atEnd, n.name).toEqual({ path: n.path, heading: n.heading, dialog: false });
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

  // Parked (review fix round 1, controller ruling: never loosen; fixme the failing kind and report). With nav-end
  // after the frame's paint, 10 local runs (Ryzen 5 5600H, PERF_REPEAT=10):
  //   - issue or Inbox: p95 14.7-16.6 ms, over 16 in 2 of 10 runs (one J+Enter or row click at 16.1-16.6 ms);
  //   - list or palette: p95 28.8-37.8 ms, over 33 in 6 of 10 runs (palette → issue up to 37.8, a first visit to
  //     All issues up to 35.3).
  // A kind has 7 or 13 values a run, so its nearest-rank p95 is its maximum. The numbers go to the user. Unpark a
  // kind (false below) once it passes.
  const PARKED: Record<Kind, boolean> = { "issue or Inbox": true, "list or palette": true };
  for (const kind of ["issue or Inbox", "list or palette"] as const) {
    (PARKED[kind] ? test.fixme : test)(`click to new page, ${kind}: p95 ≤ ${BUDGET_MS[kind]} ms`, async () => {
      const { p95: value, budget, values } = timings!.kinds[kind];
      expect(values.length).toBeGreaterThan(0);
      const body = JSON.stringify(timings, null, 2);
      await test.info().attach("nav-timings.json", { body, contentType: "application/json" });
      expect(value, `${kind}: p95 ${value} ms over ${values.join(", ")}`).toBeLessThanOrEqual(budget);
    });
  }
});
