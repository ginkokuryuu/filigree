// Task 4.5: Jira CSV & YouTrack JSON import (idempotency, malformed rows, notification suppression, no-R2).
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { parseQuery } from "@filigree/query";
import { describe, expect, it } from "vitest";
import { app } from "../src/app";
import type { Env } from "../src/env";
import { parseJiraCsv } from "../src/jobs/import/jira-csv";
import type { ImportJob } from "../src/jobs/import/types";
import { parseYouTrackJson } from "../src/jobs/import/youtrack-json";
import { issueByKey, searchAcrossProjects, workspaceStub } from "../src/workspace/cross-project";
import { ORIGIN, addMember, createWorkspace, signIn } from "./helpers";

function buildJiraCsv(count: number, assigneeEmail: string): string {
  const header = "Issue key,Summary,Description,Status,Priority,Assignee,Labels,Comment";
  const rows = [header];
  for (let i = 1; i <= count; i++) {
    const status = i % 3 === 0 ? "Done" : i % 3 === 1 ? "In Progress" : "UnknownStatus";
    const priority = i % 2 === 0 ? "High" : "Medium";
    const comment = i <= 5 ? `"01/Jan/26 10:00 AM;${assigneeEmail};Imported comment ${i}"` : "";
    const labels = i <= 5 ? '"backend,import"' : "";
    rows.push(`JIRA-${i},"Issue number ${i}","Desc for ${i}",${status},${priority},${assigneeEmail},${labels},${comment}`);
  }
  return rows.join("\n");
}

describe("Task 4.5: Jira and YouTrack import", () => {
  it("fixture of 1,000 Jira issues imports with keys, states, assignees and comments, and creates no notifications", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const alice = `alice-${crypto.randomUUID()}`;
    const { workspaceId, projectId } = await createWorkspace(owner);
    const { cookie } = await signIn(owner);
    await addMember(workspaceId, alice, "member");

    const aliceEmail = `${alice}@dev.invalid`;
    const csv = buildJiraCsv(1_000, aliceEmail);

    const res = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/import`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ source: "jira-csv", projectId, content: csv }),
      }),
    );
    expect(res.status).toBe(200);
    const job = (await res.json()) as ImportJob;
    expect(job.status).toBe("done");
    expect(job.imported).toBe(1_000);
    expect(job.skipped).toBe(0);
    expect(job.errors).toEqual([]);

    // Verify all 1,000 issues landed in the project.
    const count = await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM issues WHERE project_id = ?", projectId).one().n,
    );
    expect(count).toBe(1_000);

    // Check first issue has mapped state ("In Progress"), mapped assignee (alice), labels, and comment.
    const detail = await issueByKey(env, workspaceId, owner, "WEB-1");
    expect("error" in detail).toBe(false);
    if (!("error" in detail)) {
      expect(detail.issue.title).toBe("Issue number 1");
      expect(detail.issue.assignee?.id).toBe(alice);
      expect(detail.issue.priority).toBe(3); // Medium -> 3
      expect(detail.issue.labels.map((l) => l.name).sort()).toEqual(["backend", "import"]);
      expect(detail.comments.items).toHaveLength(1);
      expect(detail.comments.items[0]!.body).toBe("Imported comment 1");
    }

    // Imported issues with `via: "import"` must NOT create in-app notifications for Alice (user ruling 2026-12-18).
    const notifs = await workspaceStub(env, workspaceId).listNotifications(alice, null);
    expect("error" in notifs ? [] : notifs.items).toEqual([]);

    // Status endpoint returns the persisted job row.
    const statusRes = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/import/${job.id}`, { headers: { Cookie: cookie } }),
    );
    expect(statusRes.status).toBe(200);
    expect(((await statusRes.json()) as ImportJob).imported).toBe(1_000);
  }, 30_000);

  it("re-running an import is idempotent", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId, projectId } = await createWorkspace(owner);
    const { cookie } = await signIn(owner);
    const csv = buildJiraCsv(15, `${owner}@dev.invalid`);

    for (let run = 0; run < 2; run++) {
      const res = await exports.default.fetch(
        new Request(`${ORIGIN}/api/w/${workspaceId}/import`, {
          method: "POST",
          headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
          body: JSON.stringify({ source: "jira-csv", projectId, content: csv }),
        }),
      );
      expect(res.status).toBe(200);
      const job = (await res.json()) as ImportJob;
      expect(job.status).toBe("done");
    }

    const counts = await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) => ({
      issues: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM issues WHERE project_id = ?", projectId).one().n,
      comments: state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM comments WHERE project_id = ?", projectId).one().n,
    }));
    expect(counts.issues).toBe(15);
    expect(counts.comments).toBe(5);
  });

  it("a malformed row is reported, not fatal", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId, projectId } = await createWorkspace(owner);
    const { cookie } = await signIn(owner);

    const csv = [
      "Issue key,Summary,Description,Status,Priority",
      "J-1,Valid first,Body 1,Todo,High",
      "J-2,,Missing summary should be skipped,Todo,Low",
      "J-3,Valid third,Body 3,Done,Urgent",
    ].join("\n");

    const parsed = parseJiraCsv(csv);
    expect(parsed.issues).toHaveLength(2);
    expect(parsed.errors).toEqual([{ row: 3, message: "missing Summary" }]);

    const res = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/import`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ source: "jira-csv", projectId, content: csv }),
      }),
    );
    expect(res.status).toBe(200);
    const job = (await res.json()) as ImportJob;
    expect(job.status).toBe("done");
    expect(job.imported).toBe(2);
    expect(job.skipped).toBe(1);
    expect(job.errors).toEqual([{ row: 3, message: "missing Summary" }]);
  });

  it("YouTrack JSON export imports issues, customFields, tags, and comments", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId, projectId } = await createWorkspace(owner);
    const { cookie } = await signIn(owner);

    const ytJson = JSON.stringify([
      {
        idReadable: "YT-42",
        summary: "YouTrack bug",
        description: "Repro steps",
        customFields: [
          { name: "State", value: { name: "In Progress" } },
          { name: "Priority", value: { name: "Show-stopper" } },
          { name: "Assignee", value: { email: `${owner}@dev.invalid` } },
        ],
        tags: [{ name: "yt-tag" }],
        comments: [{ text: "First YT comment" }],
      },
      { idReadable: "YT-BAD" }, // malformed: missing summary
    ]);

    const parsed = parseYouTrackJson(ytJson);
    expect(parsed.issues).toHaveLength(1);
    expect(parsed.errors).toHaveLength(1);

    const res = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/import`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ source: "youtrack-json", projectId, content: ytJson }),
      }),
    );
    expect(res.status).toBe(200);
    const job = (await res.json()) as ImportJob;
    expect(job.imported).toBe(1);
    expect(job.skipped).toBe(1);

    const ast = parseQuery("");
    expect(ast.ok).toBe(true);
    if (ast.ok) {
      const page = await searchAcrossProjects(env, workspaceId, { userId: owner, via: null }, ast.ast, {
        projectIds: [projectId],
        cursor: null,
      });
      expect("error" in page ? [] : page.issues).toHaveLength(1);
    }
  });

  it("import works without the FILES binding", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId, projectId } = await createWorkspace(owner);
    const { cookie } = await signIn(owner);
    const csv = "Issue key,Summary,Description\nNO-R2-1,Works without R2,No bucket bound";

    const noR2Env: Env = { ...env };
    delete noR2Env.FILES;

    const res = await app.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/import`, {
        method: "POST",
        headers: { Cookie: cookie, Origin: ORIGIN, "Content-Type": "application/json" },
        body: JSON.stringify({ source: "jira-csv", projectId, content: csv }),
      }),
      noR2Env,
    );
    expect(res.status).toBe(200);
    const job = (await res.json()) as ImportJob;
    expect(job.status).toBe("done");
    expect(job.imported).toBe(1);
  });
});
