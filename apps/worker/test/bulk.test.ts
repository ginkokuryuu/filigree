// Task 4.6: bulk edits (500 issues = 25 tx at TX_MAX_OPS = 20) and JSONL workspace exports (no R2, round-trip).
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import type { Transaction } from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { app } from "../src/app";
import type { Env } from "../src/env";
import type { BulkEditResult } from "../src/jobs/bulk-edit";
import type { ImportJob } from "../src/jobs/import/types";
import { issueByKey, workspaceStub } from "../src/workspace/cross-project";
import { ORIGIN, addMember, createWorkspace, signIn } from "./helpers";

describe("Task 4.6: bulk edits and exports", () => {
  it("bulk state change over 500 issues lands in 25 transactions", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId, projectId } = await createWorkspace(owner);
    const { cookie } = await signIn(owner);

    // Create 500 issues (50 batches of TX_MAX_CREATES = 10).
    const ws = workspaceStub(env, workspaceId);
    for (let i = 0; i < 500; i += 10) {
      const ops: Transaction["ops"] = [];
      for (let k = 0; k < 10; k++) {
        ops.push({ kind: "issue.create", issueId: crypto.randomUUID(), projectId, title: `Bulk ${i + k}` });
      }
      const res = await ws.submit({ userId: owner, via: null }, { id: crypto.randomUUID(), projectId, ops });
      expect(res.ok).toBe(true);
    }

    const res = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/bulk`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ query: "", patch: { stateName: "Done" } }),
      }),
    );
    expect(res.status).toBe(200);
    const result = (await res.json()) as BulkEditResult;
    expect(result).toEqual({ matched: 500, updated: 500, transactions: 25 });

    // Confirm all 500 issues are now in the "Done" state.
    const doneCount = await runInDurableObject(ws, (_i, state) => {
      const doneId = state.storage.sql
        .exec<{ id: string }>("SELECT id FROM workflow_states WHERE project_id = ? AND name = 'Done'", projectId)
        .one().id;
      return state.storage.sql
        .exec<{ n: number }>("SELECT COUNT(*) AS n FROM issues WHERE project_id = ? AND state_id = ?", projectId, doneId)
        .one().n;
    });
    expect(doneCount).toBe(500);

    // Bulk delete is not offered (rejected as 400).
    const bad = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/bulk`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ query: "", patch: { deleted: true } }),
      }),
    );
    expect(bad.status).toBe(400);
  }, 30_000);

  it("export works without the FILES binding and round-trips through the importer", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const alice = `alice-${crypto.randomUUID()}`;
    const { workspaceId: srcWs, projectId: srcProj } = await createWorkspace(owner);
    const { cookie } = await signIn(owner);
    await addMember(srcWs, alice, "member");

    const ws = workspaceStub(env, srcWs);
    const labelId = crypto.randomUUID();
    expect(
      (
        await ws.submit(
          { userId: owner, via: null },
          { id: crypto.randomUUID(), projectId: null, ops: [{ kind: "label.create", labelId, name: "export-tag", color: "blue" }] },
        )
      ).ok,
    ).toBe(true);

    const issueId = crypto.randomUUID();
    const commentId = crypto.randomUUID();
    expect(
      (
        await ws.submit(
          { userId: owner, via: null },
          {
            id: crypto.randomUUID(),
            projectId: srcProj,
            ops: [
              {
                kind: "issue.create",
                issueId,
                projectId: srcProj,
                title: "Round-trip issue",
                description: "Preserved description",
                priority: 2,
                assigneeId: alice,
              },
              { kind: "issue.addLabel", issueId, labelId },
              { kind: "comment.create", commentId, issueId, body: "Preserved comment" },
            ],
          },
        )
      ).ok,
    ).toBe(true);

    // Export WITHOUT the FILES binding.
    const noR2Env: Env = { ...env };
    delete noR2Env.FILES;

    const lines: string[] = [];
    let cursor: string | null = null;
    do {
      const q = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
      const res = await app.fetch(new Request(`${ORIGIN}/api/w/${srcWs}/export${q}`, { headers: { Cookie: cookie } }), noR2Env);
      expect(res.status).toBe(200);
      const page = (await res.json()) as { items: unknown[]; nextCursor: string | null };
      for (const item of page.items) lines.push(JSON.stringify(item));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(lines).toHaveLength(1);
    const jsonl = `${lines.join("\n")}\n`;

    // Import into a fresh workspace (also with Alice as member).
    const { workspaceId: dstWs, projectId: dstProj } = await createWorkspace(owner);
    await addMember(dstWs, alice, "member");

    const impRes = await app.fetch(
      new Request(`${ORIGIN}/api/w/${dstWs}/import`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ source: "filigree-jsonl", projectId: dstProj, content: jsonl }),
      }),
      noR2Env,
    );
    expect(impRes.status).toBe(200);
    const job = (await impRes.json()) as ImportJob;
    expect(job.status).toBe("done");
    expect(job.imported).toBe(1);

    // Verify the imported issue in the destination workspace matches!
    const imported = await issueByKey(env, dstWs, owner, "WEB-1");
    expect("error" in imported).toBe(false);
    if (!("error" in imported)) {
      expect(imported.issue.title).toBe("Round-trip issue");
      expect(imported.issue.description).toBe("Preserved description");
      expect(imported.issue.priority).toBe(2);
      expect(imported.issue.assignee?.id).toBe(alice);
      expect(imported.issue.labels.map((l) => l.name)).toEqual(["export-tag"]);
      expect(imported.comments.items.map((c) => c.body)).toEqual(["Preserved comment"]);
    }
  });
});
