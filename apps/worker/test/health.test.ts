// Task 4.8: GET /api/w/:workspaceId/health reports schemaVersion and issueCount across every host.
import { env } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { WORKSPACE_MIGRATIONS } from "../src/workspace/schema";
import { workspaceStub } from "../src/workspace/cross-project";
import { ORIGIN, createWorkspace, signIn } from "./helpers";

describe("Task 4.8: workspace health endpoint", () => {
  it("reports latest schemaVersion and issue counts across single and split hosts", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId, projectId } = await createWorkspace(owner);
    const { cookie } = await signIn(owner);
    const ws = workspaceStub(env, workspaceId);

    // Create 2 issues on WorkspaceObject + 1 split project with 3 issues.
    expect(
      (
        await ws.submit(
          { userId: owner, via: null },
          {
            id: crypto.randomUUID(),
            projectId,
            ops: [
              { kind: "issue.create", issueId: crypto.randomUUID(), projectId, title: "W1" },
              { kind: "issue.create", issueId: crypto.randomUUID(), projectId, title: "W2" },
            ],
          },
        )
      ).ok,
    ).toBe(true);

    const splitProjectId = crypto.randomUUID();
    expect(
      (
        await ws.submit(
          { userId: owner, via: null },
          {
            id: crypto.randomUUID(),
            projectId: null,
            ops: [{ kind: "project.create", projectId: splitProjectId, key: "API", name: "API", visibility: "workspace" }],
          },
          { forceProjectObject: true },
        )
      ).ok,
    ).toBe(true);

    expect(
      (
        await ws.submit(
          { userId: owner, via: null },
          {
            id: crypto.randomUUID(),
            projectId: splitProjectId,
            ops: [
              { kind: "issue.create", issueId: crypto.randomUUID(), projectId: splitProjectId, title: "A1" },
              { kind: "issue.create", issueId: crypto.randomUUID(), projectId: splitProjectId, title: "A2" },
              { kind: "issue.create", issueId: crypto.randomUUID(), projectId: splitProjectId, title: "A3" },
            ],
          },
        )
      ).ok,
    ).toBe(true);

    const res = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/health`, { headers: { Cookie: cookie } }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      latestSchemaVersion: number;
      hosts: { object: string; schemaVersion: number; issueCount: number }[];
      totalIssues: number;
    };
    const latest = WORKSPACE_MIGRATIONS[WORKSPACE_MIGRATIONS.length - 1]!.version;
    expect(body.latestSchemaVersion).toBe(latest);
    expect(body.hosts).toHaveLength(2);
    expect(body.hosts.every((h) => h.schemaVersion === latest)).toBe(true);
    expect(body.totalIssues).toBe(5);
  });
});
