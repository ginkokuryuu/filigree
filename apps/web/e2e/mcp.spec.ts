import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { BASE_URL, createIssue, expect, issueRow, issueTitle, openLive, test } from "./fixtures";
import { connectAgent } from "./oauth";

// Task 3.12, Gate 3: a coding agent edits an issue over MCP and the open browser shows it within a second.
// The agent is the MCP SDK v2 client in Node; its token comes from the scripted OAuth flow (register, /authorize
// with PKCE, the consent page's own form in the signed-in browser, /token).

test("an agent's update_issue shows in an open browser within 1 s, as \"<name> (via <client>)\"", async ({ team, request }) => {
  const { a } = team;
  const clientName = "Gate 3 agent";
  const page = a.page;

  // The browser: A's page open on the issue.
  await openLive(page, team.issuesUrl);
  await createIssue(page, "Before the agent");
  await expect(issueRow(page, "Before the agent")).toHaveAccessibleName(/^WEB-\d+ /);
  await issueRow(page, "Before the agent").click();
  await expect(page).toHaveURL(/\/issue\/WEB-\d+$/);
  const key = page.url().match(/WEB-\d+$/)![0];
  await expect(issueTitle(page)).toHaveText("Before the agent");

  // The agent, in a second context of the same user's browser session: the consent step needs the page's cookie,
  // so it runs in a throwaway page of A's context.
  const consent = await a.context.newPage();
  const token = await connectAgent(consent, team.workspaceId, request, clientName);
  await consent.close();

  const client = new Client({ name: "gate-3-e2e", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  try {
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name)).toContain("update_issue");

    const result = await client.callTool({ name: "update_issue", arguments: { key, title: "Edited by the agent" } });
    const t0 = Date.now();
    expect(result.isError ?? false).toBe(false);
    await expect(issueTitle(page)).toHaveText("Edited by the agent", { timeout: 1000 });
    console.log(`MCP_TIMING tool call returned to title shown: ${Date.now() - t0} ms`);
  } finally {
    await client.close();
  }

  // The activity names the person and the agent's client.
  const activity = page.getByRole("region", { name: "Activity" });
  await expect(activity).toContainText(`${a.userId} (via ${clientName})`);
  await expect(activity).toContainText("Edited by the agent");
});
