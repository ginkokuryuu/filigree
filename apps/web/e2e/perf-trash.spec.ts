// Task 3.8 (review fix round 1): the Trash as a list page, timed by Task 2.8's method. The `perf` workspace
// (10,000 live issues) gets `DELETED` deleted issues through the dev seed, and the sidebar's Trash link is clicked
// 60 times after 3 warm-up clicks, each from the Inbox (a light page, so the click starts from a settled frame).
// The app's own `nav` measure (input event → after the destination's paint, src/perf/nav-timing.ts) is the number,
// and the gate is the list budget: p95 ≤ 33 ms. No request may happen in between.
//
// Runs in the `perf` project (playwright.config.ts: one worker, no retries, after every other spec). It sorts
// before perf.spec.ts, so that spec's run also has the deleted issues in its store (hidden from every view).
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from "@filigree/sync";
import { writeFileSync } from "node:fs";
import type { Request } from "@playwright/test";
import { devCall, expect, headerCount, issuesText, openPerf, PERF_TIMEOUT_MS, perfSeed, personAs, SEED_AVATAR_HOST, test } from "./fixtures";

const DELETED = 300;
const WARM_UP = 3;
const MEASURED = 60;
const LIST_P95_MS = 33;
/** The protocol version snapshot requests carry (`PROTOCOL_VERSION`, @filigree/sync). */
const PROTOCOL = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };

/** A fixed id per seeded issue, so a repeated run upserts the same rows. */
const deletedId = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;

test("the Trash, with 300 deleted issues beside 10,000 live ones: p95 ≤ 33 ms and no request", async ({ browser, playwright }, testInfo) => {
  test.setTimeout(3 * PERF_TIMEOUT_MS);
  const seed = perfSeed();
  const request = await playwright.request.newContext();
  const a = await personAs(browser, request, seed.ownerUserId, { viewport: { width: 1280, height: 800 } });
  try {
    // The project and a state from the snapshot's first page, then the deleted issues, 100 a request.
    const first = (await (await a.context.request.get(`/api/w/${seed.workspaceId}/snapshot`, { headers: PROTOCOL })).json()) as {
      entities: { entity: string; rows: Record<string, unknown>[] }[];
    };
    const rowsOf = (entity: string) => first.entities.find((g) => g.entity === entity)?.rows ?? [];
    const projectId = String(rowsOf("project")[0]!.id);
    const stateId = String(rowsOf("workflow_state").find((s) => s.projectId === projectId)!.id);
    const now = Date.now();
    // 25 issues per request: the server's issue cap (`SEED_ISSUE_ROWS_MAX`, Task 3.4).
    for (let start = 0; start < DELETED; start += 25) {
      const rows = Array.from({ length: Math.min(25, DELETED - start) }, (_, j) => {
        const i = start + j;
        return {
          id: deletedId(i),
          project_id: projectId,
          number: 90_001 + i,
          title: `Deleted issue ${i + 1} from the trash timing seed`,
          description: "",
          state_id: stateId,
          assignee_id: null,
          creator_id: seed.ownerUserId,
          created_at: now - 86_400_000,
          updated_at: now - i * 60_000,
          priority: i % 5,
          deleted_at: now - i * 60_000,
          deleted_by: seed.ownerUserId,
          archived_at: null,
        };
      });
      await devCall(request, "POST", "seed/rows", { workspaceId: seed.workspaceId, table: "issues", rows });
    }

    const page = a.page;
    await openPerf(page, `/w/${seed.slug}/inbox`);
    const nav = page.getByRole("navigation", { name: "Workspace" });
    const requests: string[] = [];
    const counting = { on: false };
    const onRequest = (r: Request) => {
      // The seed's avatars (a host that does not exist, answered 404) are the perf spec's accepted exception.
      if (counting.on && r.resourceType() !== "websocket" && !r.url().startsWith(SEED_AVATAR_HOST)) requests.push(`${r.method()} ${r.url()}`);
    };
    page.on("request", onRequest);

    const trashMs: number[] = [];
    for (let i = 0; i < WARM_UP + MEASURED; i++) {
      // Back to the Inbox first (not measured), then the Trash.
      await nav.getByRole("link", { name: /^Inbox/ }).click();
      await expect(page).toHaveURL(new RegExp(`/w/${seed.slug}/inbox$`));
      await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveText("Inbox");
      const before = await page.evaluate(() => {
        const w = window as unknown as { __nextNav: Promise<void> };
        const seen = performance.getEntriesByName("nav", "measure").length;
        w.__nextNav = new Promise((resolve) => {
          const observer = new PerformanceObserver(() => {
            if (performance.getEntriesByName("nav", "measure").length === seen) return;
            observer.disconnect();
            resolve();
          });
          observer.observe({ type: "measure" });
        });
        return seen;
      });
      counting.on = i >= WARM_UP;
      await nav.getByRole("link", { name: "Trash" }).click();
      await page.evaluate(() => (window as unknown as { __nextNav: Promise<void> }).__nextNav);
      await expect(page).toHaveURL(new RegExp(`/w/${seed.slug}/trash$`));
      await expect(headerCount(page)).toHaveText(issuesText(DELETED));
      await expect(page.getByRole("list", { name: "Deleted issues" }).getByRole("listitem").first()).toBeVisible();
      const ms = await page.evaluate((seen) => performance.getEntriesByName("nav", "measure")[seen]!.duration, before);
      if (i >= WARM_UP) trashMs.push(Math.round(ms * 10) / 10);
      counting.on = false;
    }
    page.off("request", onRequest);

    const sorted = [...trashMs].sort((x, y) => x - y);
    const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1]!;
    const median = sorted[Math.ceil(sorted.length / 2) - 1]!;
    const timings = { deleted: DELETED, liveIssues: seed.issues, medianMs: median, p95Ms: p95, maxMs: sorted.at(-1), ms: trashMs };
    writeFileSync(testInfo.outputPath("trash-timings.json"), JSON.stringify(timings, null, 2));
    console.log(`trash (repeat ${testInfo.repeatEachIndex}): ${DELETED} deleted; ${median}/${p95}/${sorted.at(-1)} ms median/p95/max over ${trashMs.length}`);
    expect(trashMs).toHaveLength(MEASURED);
    expect(requests).toEqual([]);
    expect(p95, `trash p95 ${p95} ms over ${trashMs.join(", ")}`).toBeLessThanOrEqual(LIST_P95_MS);
  } finally {
    await a.context.close();
    await request.dispose();
  }
});
