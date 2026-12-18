// Task 4.4: cross-project views ("my issues", paging, facets) merged across multiple hosts.
import { env } from "cloudflare:test";
import { parseQuery, SEARCH_PAGE_SIZE } from "@filigree/query";
import type { Actor, Transaction } from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { facetsAcrossProjects, searchAcrossProjects, workspaceStub } from "../src/workspace/cross-project";
import { createWorkspace } from "./helpers";

const actorOf = (userId: string): Actor => ({ userId, via: null });

async function createSplitProject(workspaceId: string, ownerId: string, key: string): Promise<string> {
  const projectId = crypto.randomUUID();
  const tx: Transaction = {
    id: crypto.randomUUID(),
    projectId: null,
    ops: [{ kind: "project.create", projectId, key, name: key, visibility: "workspace" }],
  };
  const res = await workspaceStub(env, workspaceId).submit(actorOf(ownerId), tx, { forceProjectObject: true });
  expect(res.ok).toBe(true);
  return projectId;
}

async function createIssue(
  workspaceId: string,
  ownerId: string,
  projectId: string,
  title: string,
  extra: { assigneeId?: string | null; priority?: 0 | 1 | 2 | 3 | 4 } = {},
): Promise<string> {
  const issueId = crypto.randomUUID();
  const res = await workspaceStub(env, workspaceId).submit(actorOf(ownerId), {
    id: crypto.randomUUID(),
    projectId,
    ops: [{ kind: "issue.create", issueId, projectId, title, ...extra }],
  });
  expect(res.ok).toBe(true);
  return issueId;
}

describe("Task 4.4: cross-project views across multiple hosts", () => {
  it('"my issues" merges issues from three project objects in order', async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId, projectId: p1 } = await createWorkspace(owner);
    const p2 = await createSplitProject(workspaceId, owner, "API");
    const p3 = await createSplitProject(workspaceId, owner, "OPS");

    // Create issues interleaved across all 3 hosts (workspace + 2 dedicated ProjectObjects).
    const i1 = await createIssue(workspaceId, owner, p1, "First on WEB", { assigneeId: owner, priority: 1 });
    await new Promise((r) => setTimeout(r, 5));
    const i2 = await createIssue(workspaceId, owner, p2, "Second on API", { assigneeId: owner, priority: 2 });
    await new Promise((r) => setTimeout(r, 5));
    const i3 = await createIssue(workspaceId, owner, p3, "Third on OPS", { assigneeId: owner, priority: 1 });
    // Unassigned issue should not match assignee:me.
    await createIssue(workspaceId, owner, p2, "Unassigned on API", { assigneeId: null });

    const ast = parseQuery("assignee:me");
    expect(ast.ok).toBe(true);
    if (!ast.ok) return;

    const page = await searchAcrossProjects(env, workspaceId, actorOf(owner), ast.ast, {
      projectIds: null,
      cursor: null,
    });
    expect("error" in page).toBe(false);
    if ("error" in page) return;

    expect(page.issues.map((i) => i.id)).toEqual([i3, i2, i1]);
    expect(page.nextCursor).toBeNull();
  });

  it("paging across objects returns each issue once", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId, projectId: p1 } = await createWorkspace(owner);
    const p2 = await createSplitProject(workspaceId, owner, "API");
    const p3 = await createSplitProject(workspaceId, owner, "OPS");

    // Create SEARCH_PAGE_SIZE + 12 issues across 3 hosts (3 transactions of ~20 ops, or batches of 10 creates).
    const expected = new Set<string>();
    const hosts = [p1, p2, p3];
    const total = SEARCH_PAGE_SIZE + 12;
    for (let h = 0; h < hosts.length; h++) {
      const projectId = hosts[h]!;
      const count = Math.floor(total / 3) + (h < total % 3 ? 1 : 0);
      for (let offset = 0; offset < count; offset += 10) {
        const batch = Math.min(10, count - offset);
        const ops: Transaction["ops"] = [];
        for (let k = 0; k < batch; k++) {
          const issueId = crypto.randomUUID();
          expected.add(issueId);
          ops.push({ kind: "issue.create", issueId, projectId, title: `Issue ${h}-${offset + k}`, priority: ((offset + k) % 5) as 0 | 1 | 2 | 3 | 4 });
        }
        const res = await workspaceStub(env, workspaceId).submit(actorOf(owner), {
          id: crypto.randomUUID(),
          projectId,
          ops,
        });
        expect(res.ok).toBe(true);
      }
    }

    const ast = parseQuery("");
    expect(ast.ok).toBe(true);
    if (!ast.ok) return;

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = await searchAcrossProjects(env, workspaceId, actorOf(owner), ast.ast, {
        projectIds: null,
        cursor,
      });
      expect("error" in page).toBe(false);
      if ("error" in page) return;
      for (const issue of page.issues) seen.push(issue.id);
      cursor = page.nextCursor;
      pages++;
    } while (cursor !== null && pages < 10);

    expect(pages).toBeGreaterThanOrEqual(2);
    expect(seen).toHaveLength(expected.size);
    expect(new Set(seen)).toEqual(expected);
  });

  it("facets sum across three project objects", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId, projectId: p1 } = await createWorkspace(owner);
    const p2 = await createSplitProject(workspaceId, owner, "API");
    const p3 = await createSplitProject(workspaceId, owner, "OPS");

    await createIssue(workspaceId, owner, p1, "W1", { priority: 1 });
    await createIssue(workspaceId, owner, p2, "A1", { priority: 1 });
    await createIssue(workspaceId, owner, p2, "A2", { priority: 2 });
    await createIssue(workspaceId, owner, p3, "O1", { priority: 1 });
    await createIssue(workspaceId, owner, p3, "O2", { priority: 3 });

    const ast = parseQuery("");
    expect(ast.ok).toBe(true);
    if (!ast.ok) return;

    const facets = await facetsAcrossProjects(env, workspaceId, actorOf(owner), ast.ast, {
      projectIds: null,
      field: "priority",
    });
    expect("error" in facets).toBe(false);
    if ("error" in facets) return;

    const byKey = new Map(facets.counts.map((c) => [c.id, c.count]));
    expect(byKey.get("1")).toBe(3);
    expect(byKey.get("2")).toBe(1);
    expect(byKey.get("3")).toBe(1);
  });
});
