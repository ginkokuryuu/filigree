import { createHash, randomBytes } from "node:crypto";
import type { APIRequestContext } from "@playwright/test";
import { mcpHeaders } from "../../../scripts/mcp-agent";
import { BASE_URL, expect, openLive, test, type Person, type Team } from "./fixtures";

// Task 3.11: Settings → Connected agents lists the user's OAuth grants and revokes them. Each test makes a real
// grant: it registers a client, approves it on the consent page as the signed-in person (PKCE), exchanges the code
// and calls /mcp with the token. Locally Miniflare's KV is immediate, so a revoked token gets 401 at once.

const CALLBACK = "http://127.0.0.1:33418/callback";

/** Registers a client, approves it through the consent page for the team's workspace, and returns its access token. */
async function connect(who: Person, team: Team, request: APIRequestContext, clientName: string): Promise<string> {
  const reg = await request.post(`${BASE_URL}/register`, {
    data: { redirect_uris: [CALLBACK], client_name: clientName, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] },
  });
  expect(reg.status()).toBe(201);
  const { client_id } = (await reg.json()) as { client_id: string };
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: CALLBACK,
    scope: "read write delete",
    state: "agents-e2e",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });

  const page = who.page;
  let code: string | null = null;
  // The agent's loopback callback, answered here: nothing listens on that port.
  await page.route((url) => url.href.startsWith(`${CALLBACK}?`), (route) => {
    code = new URL(route.request().url()).searchParams.get("code");
    return route.fulfill({ status: 200, contentType: "text/plain", body: "ok" });
  });
  await page.goto(`/authorize?${q}`);
  await page.getByLabel("Workspace").selectOption(team.workspaceId);
  await page.getByRole("button", { name: "Approve" }).click();
  await expect.poll(() => code).toBeTruthy();

  const exchanged = await request.post(`${BASE_URL}/token`, {
    form: { grant_type: "authorization_code", code: code!, redirect_uri: CALLBACK, client_id, code_verifier: verifier },
  });
  expect(exchanged.status()).toBe(200);
  return ((await exchanged.json()) as { access_token: string }).access_token;
}

/** A `tools/list` call at /mcp: 200 while the token is good, 401 once it is revoked. */
async function mcpStatus(request: APIRequestContext, accessToken: string): Promise<number> {
  const res = await request.post(`${BASE_URL}/mcp`, {
    headers: mcpHeaders(accessToken),
    data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  });
  return res.status();
}

test("settings lists a connected agent with its scopes and workspace; Revoke ends its access", async ({ team, request }) => {
  const token = await connect(team.a, team, request, "E2E agent");
  expect(await mcpStatus(request, token)).toBe(200);

  const page = team.a.page;
  await openLive(page, `/w/${team.slug}/settings`);
  await page.getByRole("link", { name: "Connected agents" }).click();
  await expect(page).toHaveURL(/\/settings\/agents$/);

  const row = page.getByRole("listitem").filter({ hasText: "E2E agent" });
  await expect(row).toBeVisible();
  await expect(row).toContainText("127.0.0.1:33418");
  await expect(row).toContainText(/Team .+ · Read, Write, Delete/);
  await expect(page.getByText("replaces its older connection, even one for another workspace")).toBeVisible();

  // Cancel keeps it.
  await row.getByRole("button", { name: "Revoke E2E agent" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(row.getByRole("button", { name: "Revoke E2E agent" })).toBeVisible();
  expect(await mcpStatus(request, token)).toBe(200);

  await row.getByRole("button", { name: "Revoke E2E agent" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Revoke agent" }).click();
  await expect(row.getByText("Revoked; may take up to a minute")).toBeVisible();
  expect(await mcpStatus(request, token)).toBe(401);

  // The next visit no longer lists it.
  await page.reload();
  await expect(page.getByText("No agents are connected.")).toBeVisible();
});

test("a viewer's grant shows write and delete as not allowed", async ({ team, request }) => {
  await connect(team.viewer, team, request, "Viewer agent");
  const page = team.viewer.page;
  await openLive(page, `/w/${team.slug}/settings/agents`);
  const row = page.getByRole("listitem").filter({ hasText: "Viewer agent" });
  await expect(row).toContainText("Read, Write (not allowed for viewers), Delete (not allowed for viewers)");
});

test("with no agents, the page says what one is and where to connect it", async ({ team }) => {
  const page = team.b.page;
  await openLive(page, `/w/${team.slug}/settings/agents`);
  await expect(page.getByText("No agents are connected.")).toBeVisible();
  await expect(page.getByText(`${BASE_URL}/mcp`)).toBeVisible();
});

test("a grant for another workspace is listed there; once the user has left, it reads No access", async ({ team, request }) => {
  const viewer = team.viewer;
  await connect(viewer, team, request, "Away agent");

  // The viewer opens a workspace of their own, where the team workspace's grant is for "another" workspace.
  const own = `own-${team.slug}`;
  const created = await request.post(`${BASE_URL}/api/workspaces`, {
    headers: { origin: BASE_URL, cookie: `__Host-filigree_session=${viewer.token}` },
    data: { name: "Own space", slug: own, firstProject: { key: "OWN", name: "Own" } },
  });
  expect(created.status()).toBe(201);
  const page = viewer.page;
  await openLive(page, `/w/${own}/settings/agents`);
  const row = page.getByRole("listitem").filter({ hasText: "Away agent" });
  await expect(row).toContainText("Read, Write, Delete (what it can do depends on your role there)");

  const removed = await request.delete(`${BASE_URL}/api/w/${team.workspaceId}/members/${viewer.userId}`, {
    headers: { origin: BASE_URL, cookie: `__Host-filigree_session=${team.a.token}` },
  });
  expect(removed.ok()).toBe(true);
  await page.reload();
  await expect(row).toContainText("No access (you are no longer a member)");
  await expect(row).not.toContainText("Read, Write");
});
