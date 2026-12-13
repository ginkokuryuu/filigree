// Task 2.8, on the `perf` seed (10,000 issues in one project): every page change appears within one frame
// and makes no HTTP request. The app marks `nav-start` on the pointerdown or keydown that navigates and
// `nav-end` at the first animation frame after the destination route's commit (src/perf/nav-timing.ts), and
// measures `nav` between them. This drives 23 navigations of every kind (a row, a sidebar link, the
// breadcrumb, Esc back, J then Enter, the palette, the Inbox), discards the first 3 as warm-up and gates the
// p95 of the other 20 at 16 ms.
//
// Runs as its own Playwright project (`perf`, playwright.config.ts): after every other spec, one worker, no
// retries, repeated `PERF_REPEAT` times. Each run writes its numbers to `nav-timings.json` in its output folder.
import { writeFileSync } from "node:fs";
import type { Page, Request } from "@playwright/test";
import { BASE_URL, expect, openPerf, PERF_TIMEOUT_MS, perfSeed, personAs, test, type Person } from "./fixtures";

/** Navigations discarded before measuring, then measured. */
const WARM_UP = 3;
const MEASURED = 20;
/** One frame (Global Constraints: click to new page). */
const BUDGET_MS = 16;

/** The 95th percentile by nearest rank: of 20 values, the 19th smallest. */
function p95(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(0.95 * sorted.length) - 1]!;
}

/** What the page looked like when `nav-end` was marked (recorded by the init script below). */
interface NavEnd {
  path: string;
  heading: string | null;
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
      w.__navEnds.push({ path: location.pathname + location.search, heading: document.querySelector("main h1")?.textContent ?? null });
    }
    return entry;
  };
}

interface Run {
  /** Each navigation: what it was, where it went, its `nav` measure, and the page at `nav-end`. */
  navs: { name: string; path: string; heading: string; ms: number; atEnd: NavEnd }[];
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
  const cycle: { name: string; go: (round: number) => Promise<RegExp> }[] = [
    {
      name: "row click → issue",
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
      go: async () => {
        await page.keyboard.press("Escape");
        return listPath;
      },
    },
    {
      name: "J, Enter → issue",
      go: async () => {
        await page.keyboard.press("j");
        await expect(rows(page).first().getByRole("link")).toBeFocused();
        await page.keyboard.press("Enter");
        return issuePath;
      },
    },
    {
      name: "breadcrumb → project list",
      go: async () => {
        await page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link").click();
        return listPath;
      },
    },
    {
      name: "sidebar → Inbox",
      go: async () => {
        await nav(page).getByRole("link", { name: /^Inbox/ }).click();
        return new RegExp(`/w/${seed.slug}/inbox$`);
      },
    },
    {
      name: "sidebar → My issues",
      go: async () => {
        await nav(page).getByRole("link", { name: "My issues" }).click();
        return new RegExp(`/w/${seed.slug}/my-issues$`);
      },
    },
    {
      name: "sidebar → All issues",
      go: async () => {
        await nav(page).getByRole("link", { name: "All issues" }).click();
        return new RegExp(`/w/${seed.slug}/issues$`);
      },
    },
    {
      name: "palette → issue",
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
    navs.push({ name: step.name, ...at, ms: 0, atEnd: { path: "", heading: null } });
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

test.describe("click to new page", () => {
  test.describe.configure({ mode: "serial", timeout: PERF_TIMEOUT_MS });

  let run: Run | null = null;
  let timings: { repeat: number; p95: number; values: number[]; navigations: string[]; warmUp: string[] } | null = null;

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
    const values = measured.map((n) => Math.round(n.ms * 10) / 10);
    timings = {
      repeat: testInfo.repeatEachIndex,
      p95: p95(values),
      values,
      navigations: measured.map((n) => `${n.name}: ${n.ms.toFixed(1)} ms`),
      warmUp: run.navs.slice(0, WARM_UP).map((n) => `${n.name}: ${n.ms.toFixed(1)} ms`),
    };
    writeFileSync(testInfo.outputPath("nav-timings.json"), JSON.stringify(timings, null, 2));
    console.log(`nav p95 ${timings.p95} ms (repeat ${timings.repeat}): ${values.join(", ")}`);
  });

  test("every navigation's measure ends on its destination", () => {
    for (const n of run!.navs) {
      expect(n.atEnd, n.name).toEqual({ path: n.path, heading: n.heading });
    }
  });

  test("no HTTP request between click and new page", () => {
    // Avatars are the one exception: an `<img>` of another site's picture, which the page never waits for.
    // The seed's pictures are on a host that does not exist, answered 404 by the test (fixtures.ts), and
    // Playwright's routing turns the HTTP cache off, so each avatar shown asks again; a browser keeps a loaded
    // picture in its cache. Every other request (the API, the app's own files, the app's images) counts.
    const avatars = run!.requests.filter((r) => r.type === "image" && !r.url.startsWith(`GET ${BASE_URL}/`));
    const others = run!.requests.filter((r) => !avatars.includes(r));
    test.info().annotations.push({ type: "avatar requests (not counted)", description: String(avatars.length) });
    expect(others.map((r) => `${r.type} ${r.url}`)).toEqual([]);
  });

  // The gate itself. Parked (controller ruling, Task 2.8): after the row performance pass, list pages still take
  // about 20-24 ms on a fast desktop, so this would fail every build; the numbers go to the user, who decides.
  // The navigations, the destination check, the zero-request check and the per-run numbers (nav-timings.json,
  // printed by CI) all still run. 16 ms is the spec's budget: do not widen it here.
  test.fixme("click to new page ≤ 16 ms", async () => {
    expect(timings!.values).toHaveLength(MEASURED);
    const body = JSON.stringify(timings, null, 2);
    await test.info().attach("nav-timings.json", { body, contentType: "application/json" });
    expect(timings!.p95, body).toBeLessThanOrEqual(BUDGET_MS);
  });
});
