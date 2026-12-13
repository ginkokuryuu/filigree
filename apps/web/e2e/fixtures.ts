// Shared e2e setup: users signed in through the dev endpoints (routes/dev.ts, behind the dev key that
// playwright.config.ts passes to `wrangler dev`), a workspace, and helpers that read the app's sync status.
import { randomUUID } from "node:crypto";
import {
  test as base,
  expect,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
  type WebSocketRoute,
} from "@playwright/test";

export const BASE_URL = "http://localhost:8787";
const SESSION_COOKIE = "__Host-filigree_session";

function devKey(): string {
  const key = process.env.DEV_ENDPOINTS_KEY;
  if (!key) throw new Error("DEV_ENDPOINTS_KEY is not set (playwright.config.ts sets it)");
  return key;
}

export const uid = (prefix: string) => `e2e-${prefix}-${randomUUID().slice(0, 8)}`;

/** A dev endpoint call: the dev key always, `Origin` on every non-GET request (requireSameOrigin). */
export async function devCall<T>(request: APIRequestContext, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { "x-filigree-dev-key": devKey() };
  if (method !== "GET") headers.origin = BASE_URL;
  const res = await request.fetch(`${BASE_URL}/api/dev/${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { data: body }),
  });
  if (!res.ok()) throw new Error(`${method} /api/dev/${path} → ${res.status()} ${await res.text()}`);
  return (await res.json()) as T;
}

/** A session token for `userId` (the user is created if missing). */
async function devSession(request: APIRequestContext, userId: string): Promise<string> {
  return (await devCall<{ cookie: string }>(request, "POST", "session", { userId })).cookie;
}

/**
 * A browser context signed in with session `token`. The cookie is host-only with path `/`
 * (Playwright's `url` form, with no `domain` or `path`), as `__Host-` requires. The `url` is the
 * base URL with the `https:` scheme: Playwright derives `secure` from the scheme, so an `http:` URL
 * makes the cookie non-`Secure`, which Chromium refuses for a `__Host-` name ("Invalid cookie
 * fields"). Chromium still sends a `Secure` cookie to http://localhost.
 */
async function signedInContext(browser: Browser, token: string, options: BrowserContextOptions = {}): Promise<BrowserContext> {
  const context = await browser.newContext({ ...options, baseURL: BASE_URL });
  const url = BASE_URL.replace(/^http:/, "https:");
  await context.addCookies([{ name: SESSION_COOKIE, value: token, url, secure: true, httpOnly: true, sameSite: "Lax" }]);
  return context;
}

export interface Person {
  userId: string;
  token: string;
  context: BrowserContext;
  page: Page;
  /**
   * Set by `routeSockets`: the page's sync sockets, routed through Playwright so the test can drop
   * them. Unset, the page's socket goes straight to the Worker.
   */
  sockets: SocketSwitch | null;
}

interface SocketSwitch {
  /** While set, every new sync socket is closed as soon as it is opened. */
  offline: boolean;
  /** Open sockets: the page side and its server connection. */
  open: Set<{ page: WebSocketRoute; server: WebSocketRoute }>;
}

// The app adds `?user=<id>` (the user its store belongs to) to the upgrade URL.
const SYNC_SOCKET = /\/api\/w\/[^/]+\/sync(\?|$)/;

/**
 * Routes the person's sync sockets to the server through a switch that `dropSocket` turns off. Only
 * for the person a test drops, and before their page opens the app (it applies to new sockets).
 */
export async function routeSockets(person: Person): Promise<void> {
  person.sockets = await routeSyncSockets(person.page);
}

async function routeSyncSockets(page: Page): Promise<SocketSwitch> {
  const sockets: SocketSwitch = { offline: false, open: new Set() };
  await page.routeWebSocket(SYNC_SOCKET, (ws) => {
    if (sockets.offline) {
      void ws.close({ code: 4000, reason: "e2e: offline" });
      return;
    }
    // With no message or close handlers, messages and closes are forwarded both ways.
    sockets.open.add({ page: ws, server: ws.connectToServer() });
  });
  return sockets;
}

export interface Team {
  slug: string;
  workspaceId: string;
  /** The owner, who created the workspace. */
  a: Person;
  /** A `member`. */
  b: Person;
  /** A `viewer`. */
  viewer: Person;
  /** `/w/<slug>/issues`. */
  issuesUrl: string;
}

/**
 * A workspace created by A through `POST /api/workspaces`, then B made a `member` and the viewer a
 * `viewer` through `POST /api/dev/member` (after `POST /api/dev/session`, which creates their users).
 * No page is opened yet.
 */
async function createTeam(browser: Browser, request: APIRequestContext): Promise<Team> {
  const [aId, bId, viewerId] = [uid("a"), uid("b"), uid("viewer")];
  const [aToken, bToken, viewerToken] = await Promise.all([devSession(request, aId), devSession(request, bId), devSession(request, viewerId)]);

  const slug = uid("ws");
  const res = await request.post(`${BASE_URL}/api/workspaces`, {
    headers: { origin: BASE_URL, cookie: `${SESSION_COOKIE}=${aToken}` },
    data: { name: `Team ${slug.slice(-8)}`, slug, firstProject: { key: "WEB", name: "Website" } },
  });
  if (res.status() !== 201) throw new Error(`POST /api/workspaces → ${res.status()} ${await res.text()}`);
  const { id: workspaceId } = (await res.json()) as { id: string };

  await devCall(request, "POST", "member", { workspaceId, userId: bId, role: "member" });
  await devCall(request, "POST", "member", { workspaceId, userId: viewerId, role: "viewer" });

  const person = async (userId: string, token: string): Promise<Person> => {
    const context = await signedInContext(browser, token);
    const page = await context.newPage();
    return { userId, token, context, page, sockets: null };
  };
  return {
    slug,
    workspaceId,
    a: await person(aId, aToken),
    b: await person(bId, bToken),
    viewer: await person(viewerId, viewerToken),
    issuesUrl: `/w/${slug}/issues`,
  };
}

/** A signed-in user who belongs to no workspace yet (an invitee). Close their context when done. */
export async function outsider(browser: Browser, request: APIRequestContext): Promise<Person> {
  const userId = uid("outsider");
  const token = await devSession(request, userId);
  const context = await signedInContext(browser, token);
  return { userId, token, context, page: await context.newPage(), sockets: null };
}

export const test = base.extend<{ team: Team }>({
  team: async ({ browser, request }, use) => {
    const team = await createTeam(browser, request);
    await use(team);
    await Promise.all([team.a, team.b, team.viewer].map((p) => p.context.close()));
  },
});

export { expect };

// --- sync status ---

const STATUS = '[data-testid="sync-status"]';

/** The sync status element in the sidebar footer. */
export const syncStatus = (page: Page) => page.locator(STATUS);

/** Opens `url` and waits until the app is caught up (`Live`). */
export async function openLive(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await expect(syncStatus(page)).toHaveAttribute("data-status", "live", { timeout: 15_000 });
}

/**
 * Starts recording every value the sync status takes (a MutationObserver on its `data-status`), so a
 * short state such as `syncing` during catch-up is not missed between two polls.
 */
export async function recordStatus(page: Page): Promise<void> {
  await page.evaluate((selector) => {
    const w = window as unknown as { __statusLog: string[] };
    w.__statusLog = [];
    let last: string | undefined;
    const read = () => {
      const value = document.querySelector<HTMLElement>(selector)?.dataset.status;
      if (value !== undefined && value !== last) {
        last = value;
        w.__statusLog.push(value);
      }
    };
    read();
    new MutationObserver(read).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["data-status"],
    });
  }, STATUS);
}

export const statusLog = (page: Page) => page.evaluate(() => (window as unknown as { __statusLog: string[] }).__statusLog);

/** Asserts the recorded statuses include `offline`, then `syncing`, then `live`, in that order. */
export async function expectReconnected(page: Page): Promise<void> {
  await expect(syncStatus(page)).toHaveAttribute("data-status", "live", { timeout: 15_000 });
  const log = await statusLog(page);
  const offline = log.indexOf("offline");
  const syncing = log.indexOf("syncing", offline);
  const live = log.indexOf("live", syncing);
  expect(offline, `status log ${log.join(" → ")}`).toBeGreaterThanOrEqual(0);
  expect(syncing, `status log ${log.join(" → ")}`).toBeGreaterThan(offline);
  expect(live, `status log ${log.join(" → ")}`).toBeGreaterThan(syncing);
}

// --- issues through the UI ---

/** Creates an issue through the page header's New issue dialog (the first New issue button in the page). */
export async function createIssue(page: Page, title: string): Promise<void> {
  await page.getByRole("main").getByRole("button", { name: "New issue" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New issue" });
  await dialog.getByLabel("Title").fill(title);
  await dialog.getByRole("button", { name: "Create issue" }).click();
  await expect(dialog).toBeHidden();
}

/** The list row of the issue titled `title`. */
export const issueRow = (page: Page, title: string) => page.getByRole("link", { name: new RegExp(`\\b${escape(title)}$`) });

/** The id of the issue a list row's link opens: the row (Task 2.5) carries it, around the link. */
export const issueIdOf = (link: Locator) => link.locator("xpath=ancestor-or-self::*[@data-issue-id][1]").getAttribute("data-issue-id");

/** Renames the issue open on the issue page: click the title, type, Enter. */
export async function renameOpenIssue(page: Page, title: string): Promise<void> {
  await issueTitle(page).getByRole("button").click();
  const input = page.getByRole("textbox", { name: "Title" });
  await input.fill(title);
  await input.press("Enter");
}

/** The issue page's title. */
export const issueTitle = (page: Page) => page.getByRole("heading", { level: 1 });

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// --- dropping a socket ---
//
// `context.setOffline(true)` does not close an open WebSocket in Chromium, so the app's own `offline`
// event handler is what shows `Offline` there (test "browser offline shows Offline"). Tests that need a
// dead socket with the browser still online drop it through its Playwright route instead.

/**
 * Closes the person's sync socket and refuses new ones until `restoreSocket`, so the app shows
 * `Offline` and retries on its backoff.
 */
export async function dropSocket(person: Person): Promise<void> {
  const sockets = routed(person);
  sockets.offline = true;
  for (const ws of sockets.open) {
    await ws.page.close({ code: 4000, reason: "e2e: offline" });
    await ws.server.close();
  }
  sockets.open.clear();
  await expect(syncStatus(person.page)).toHaveAttribute("data-status", "offline", { timeout: 5000 });
}

/** Lets the next reconnect attempt through. */
export function restoreSocket(person: Person): void {
  routed(person).offline = false;
}

function routed(person: Person): SocketSwitch {
  if (person.sockets === null) throw new Error(`call routeSockets(${person.userId}) before opening the page`);
  return person.sockets;
}

// --- the perf seed (Task 2.5) ---

/** The host of the seed's member pictures (tools/seed): it does not exist, so tests answer it themselves. */
export const SEED_AVATAR_HOST = "https://avatars.example.com/";

/** The environment variable global-setup.ts passes the perf workspace in. */
export const PERF_SEED_ENV = "FILIGREE_E2E_PERF_SEED";

/** The `perf` preset as global-setup.ts loaded it: 10,000 issues in one project. */
export interface PerfSeed {
  slug: string;
  workspaceId: string;
  /** The seed's first member, the owner. */
  ownerUserId: string;
  /** A seed member with the `member` role. */
  memberUserId: string;
  projectKey: string;
  issues: number;
}

export function perfSeed(): PerfSeed {
  const raw = process.env[PERF_SEED_ENV];
  if (raw === undefined) throw new Error(`${PERF_SEED_ENV} is not set: global-setup.ts loads the perf seed`);
  return JSON.parse(raw) as PerfSeed;
}

/**
 * A signed-in browser for `userId` (an existing user), with one page; `options` set the context's viewport,
 * colour scheme and the like. Close its context when done.
 */
export async function personAs(
  browser: Browser,
  request: APIRequestContext,
  userId: string,
  options: BrowserContextOptions = {},
): Promise<Person> {
  const token = await devSession(request, userId);
  const context = await signedInContext(browser, token, options);
  // The seed's members have pictures on a host that does not exist: answer at once instead of a DNS failure each.
  await context.route(`${SEED_AVATAR_HOST}**`, (route) => route.fulfill({ status: 404 }));
  return { userId, token, context, page: await context.newPage(), sockets: null };
}

/**
 * Opens `url` and waits until the app is caught up; the perf snapshot is about 60 pages. Below 768px the
 * sync status is in the closed drawer, so a narrow page waits for the header's count instead.
 */
export async function openPerf(page: Page, url: string): Promise<void> {
  await page.goto(url);
  const narrow = (page.viewportSize()?.width ?? 1280) < 768;
  // The header's count shows once the snapshot has loaded.
  if (narrow) await expect(headerCount(page)).toBeVisible({ timeout: 60_000 });
  else await expect(syncStatus(page)).toHaveAttribute("data-status", "live", { timeout: 60_000 });
}

/** The page header's count (the issues the page shows): `10000 issues` to assistive tech. */
export const headerCount = (page: Page) => page.locator("main header").locator(".tabular-nums").first();

/** What `headerCount` reads for `n` issues. */
export const issuesText = (n: number) => new RegExp(`^${n} issues?$`);

/** Perf tests open 10,000 issues in one or two browsers. */
export const PERF_TIMEOUT_MS = 120_000;
