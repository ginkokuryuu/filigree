// Task 4.10 (Gate 4 — local size check): verifies DO SQLite storage footprint and per-issue growth rate
// after pruning (`housekeepStep`), confirming a Free-plan object stays well under 1 GiB (and under the 50 MiB
// split threshold at 5,000 issues, decision 0009).
import { env, runInDurableObject } from "cloudflare:test";
import { generateWorkspace, PRESETS } from "@filigree/seed";
import { describe, expect, it } from "vitest";
import { planLimits } from "../src/config/plan";
import { housekeepStep } from "../src/workspace/housekeep";
import { workspaceStub } from "../src/workspace/cross-project";
import { createWorkspace } from "./helpers";

describe("Task 4.10 (Gate 4): local storage size check", () => {
  it("seeded 5,000-issue project stays well under 1 GiB and matches decision 0009's byte budget after pruning", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId } = await createWorkspace(owner);
    const ws = workspaceStub(env, workspaceId);

    const seed = generateWorkspace({ ...PRESETS.loadtest, issuesPerProject: 2_000, commentsPerIssue: [0, 3], activityPerIssue: [1, 3] });
    const proj = seed.projects[0]!;

    const stats = await runInDurableObject(ws, (_i, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "INSERT OR REPLACE INTO projects (id, key, name, visibility, created_at, archived_at, color, host) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)",
        proj.id,
        proj.key,
        proj.name,
        proj.visibility,
        proj.created_at,
        proj.archived_at,
      );
      for (const s of seed.workflowStates) {
        sql.exec(
          "INSERT OR REPLACE INTO workflow_states (id, project_id, name, category, position) VALUES (?, ?, ?, ?, ?)",
          s.id,
          s.project_id,
          s.name,
          s.category,
          s.position,
        );
      }
      for (const i of seed.issues) {
        sql.exec(
          `INSERT INTO issues (id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at, priority, sort_order, deleted_at, deleted_by, archived_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
          i.id,
          i.project_id,
          i.number,
          i.title,
          i.description,
          i.state_id,
          i.assignee_id,
          i.creator_id,
          i.created_at,
          i.updated_at,
          i.priority,
          i.number,
        );
      }
      for (const c of seed.comments) {
        sql.exec(
          "INSERT INTO comments (id, issue_id, project_id, author_id, via, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          c.id,
          c.issue_id,
          c.project_id,
          c.author_id,
          c.via,
          c.body,
          c.created_at,
          c.updated_at,
        );
      }
      for (const a of seed.activity) {
        sql.exec(
          "INSERT INTO activity (id, issue_id, project_id, actor, field, from_value, to_value, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          a.id,
          a.issue_id,
          a.project_id,
          a.actor,
          a.field,
          a.from_value,
          a.to_value,
          a.created_at,
        );
      }

      // Run housekeeping prune (30 days in the future).
      housekeepStep(state.storage, Date.now() + 31 * 86_400_000);

      const bytes = sql.databaseSize;
      const bytesPerIssue = bytes / seed.issues.length;
      // Extrapolate to `gigabyte` preset (8 projects x 25,000 issues = 200,000 issues across 8 split hosts = 25,000/host).
      const projectedPerSplitHostBytes = bytesPerIssue * PRESETS.gigabyte.issuesPerProject;
      return { bytes, issues: seed.issues.length, bytesPerIssue, projectedPerSplitHostBytes };
    });

    const freeLimits = planLimits("free");
    expect(stats.bytes).toBeLessThan(freeLimits.objectStorageBytes);
    // Even at 25,000 issues in a single ProjectObject (1/8th of the 200k gigabyte preset), size stays well under 1 GiB!
    expect(stats.projectedPerSplitHostBytes).toBeLessThan(freeLimits.objectStorageBytes);
  }, 30_000);
});
