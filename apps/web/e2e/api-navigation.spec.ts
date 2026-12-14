import { createHash, randomBytes } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import { BASE_URL, expect, test } from "./fixtures";

// Regression: with `not_found_handling: "single-page-application"`, the assets layer answers browser
// navigations (Sec-Fetch-Mode: navigate, Accept: text/html) with index.html before the Worker runs,
// unless `assets.run_worker_first` lists the API paths. This broke the OAuth redirects and callbacks.
test("a browser navigation to an API route reaches the Worker, not the SPA", async ({ page }) => {
  const res = await page.goto("/api/auth/providers");
  expect(res?.status()).toBe(200);
  expect(res?.headers()["content-type"]).toContain("application/json");
  const body = JSON.parse(await page.locator("body").innerText()) as { providers: unknown };
  expect(Array.isArray(body.providers)).toBe(true);
});

// Task 3.9: an MCP agent opens /authorize in the user's browser. It must reach the Worker's consent page (or its
// redirect to sign-in), never the SPA's index.html.
test.describe("the agents' consent page", () => {
  const CALLBACK = "http://127.0.0.1:33418/callback";

  /** A registered client (an agent's `POST /register`, which must reach the Worker too) and its authorize path. */
  async function authorizePath(request: APIRequestContext): Promise<string> {
    const res = await request.post(`${BASE_URL}/register`, {
      data: { redirect_uris: [CALLBACK], client_name: "E2E agent", token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] },
    });
    expect(res.status()).toBe(201);
    const { client_id } = (await res.json()) as { client_id: string };
    const challenge = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
    const q = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: CALLBACK,
      scope: "read write",
      state: "e2e-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    return `/authorize?${q}`;
  }

  test("signed out, page.goto('/authorize?…') gets the sign-in redirect, not the SPA", async ({ page, request }) => {
    const res = await page.goto(await authorizePath(request));
    expect(res?.ok()).toBe(true);
    await expect(page).toHaveURL(/\/sign-in\?next=authorize$/);
    await expect(page.getByRole("heading", { name: "Filigree" })).toBeVisible();
  });

  test("signed in, it gets the consent page, and Approve sends the agent its code", async ({ team, request }) => {
    const page = team.a.page;
    const path = await authorizePath(request);
    const res = await page.goto(path);
    expect(res?.status()).toBe(200);
    expect(res?.headers()["x-frame-options"]).toBe("DENY");
    await expect(page.getByRole("heading", { name: "E2E agent wants to access your Filigree workspace" })).toBeVisible();
    await expect(page.locator("#root")).toHaveCount(0);
    await expect(page.getByText("127.0.0.1", { exact: true })).toBeVisible();

    // The agent's loopback callback, answered here (nothing listens on that port). The approval's redirect
    // reaches it: the page's CSP `form-action` names the callback's origin, as Chromium requires.
    let reached: URL | null = null;
    await page.route((url) => url.href.startsWith(`${CALLBACK}?`), (route) => {
      reached = new URL(route.request().url());
      return route.fulfill({ status: 200, contentType: "text/plain", body: "ok" });
    });
    await page.getByLabel("Workspace").selectOption(team.workspaceId);
    await page.getByRole("button", { name: "Approve" }).click();
    await expect.poll(() => reached?.searchParams.get("state") ?? null).toBe("e2e-state");
    expect(reached!.searchParams.get("code")).toBeTruthy();
  });
});
