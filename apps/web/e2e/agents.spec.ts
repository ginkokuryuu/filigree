import type { APIRequestContext } from "@playwright/test";
import { mcpHeaders } from "../../../scripts/mcp-agent";
import { BASE_URL, expect, openLive, test, type Person, type Team } from "./fixtures";
import { connectAgent } from "./oauth";

// Task 3.11: Settings → Connected agents lists the user's OAuth grants and revokes them. Each test makes a real
// grant: it registers a client, approves it on the consent page as the signed-in person (PKCE), exchanges the code
// and calls /mcp with the token. Locally Miniflare's KV is immediate, so a revoked token gets 401 at once.

/** Registers a client and approves it through the consent page for the team's workspace; returns its access token. */
const connect = (who: Person, team: Team, request: APIRequestContext, clientName: string) =>
  connectAgent(who.page, team.workspaceId, request, clientName);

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
