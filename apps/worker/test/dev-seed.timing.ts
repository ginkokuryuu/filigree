// One `POST /api/dev/seed/rows` batch of issues, as the object runs it (`devSeedRows`), with Task 3.4's FTS5
// insert trigger indexing each new issue. Timed as in bulk-cpu.timing.ts: wall time in the workers pool stands for
// CPU time (no I/O in the event); of 9 timed batches after a warm-up, the 8th fastest must be at or under the
// 7 ms design line (decision 0002). Each batch inserts new issues, as a first load of the seed does. 100 issues
// per batch measured 21-28 ms (8th of 9) with the trigger, 4-6 ms without; hence SEED_ISSUE_ROWS_MAX = 25.
import { env, runInDurableObject } from "cloudflare:test";
import { generateWorkspace, PRESETS } from "@filigree/seed";
import { describe, expect, it } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import { SEED_ISSUE_ROWS_MAX, type SeedRow } from "../src/workspace/dev-seed";
import type { WorkspaceObject } from "../src/workspace/object";
import { createWorkspace } from "./helpers";

const DESIGN_LINE_MS = 7;
const RUNS = 9;

describe("dev seed batch CPU", { retry: 2 }, () => {
  it("a seed batch of SEED_ISSUE_ROWS_MAX (25) issues, each indexed by the FTS5 trigger, stays under 7 ms CPU", async () => {
    const { workspaceId, projectId } = await createWorkspace(`owner-${crypto.randomUUID().slice(0, 8)}`);
    const stub = workspaceStub(env, workspaceId);
    const issues = generateWorkspace(PRESETS.loadtest).issues.slice(0, (RUNS + 1) * SEED_ISSUE_ROWS_MAX);
    const times: number[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const rows: SeedRow<"issues">[] = issues
        .slice(run * SEED_ISSUE_ROWS_MAX, (run + 1) * SEED_ISSUE_ROWS_MAX)
        .map((i) => ({ ...i, project_id: projectId, deleted_at: null, deleted_by: null, archived_at: null }) as SeedRow<"issues">);
      const r = await runInDurableObject(stub, async (instance, state) => {
        // Counts every statement's rows written, as billed (the upsert and the trigger's index write).
        const sql = state.storage.sql;
        const exec = sql.exec.bind(sql);
        let rowsWritten = 0;
        sql.exec = ((query: string, ...bindings: unknown[]) => {
          const cursor = exec(query, ...bindings);
          const out = cursor.toArray();
          rowsWritten += cursor.rowsWritten;
          return { ...cursor, toArray: () => out, one: () => out[0] } as unknown as SqlStorageCursor<Record<string, SqlStorageValue>>;
        }) as typeof sql.exec;
        const start = performance.now();
        await (instance as WorkspaceObject).devSeedRows("issues", rows);
        const ms = performance.now() - start;
        sql.exec = exec;
        const docs = state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM issues_fts_docsize").one().n;
        return { ms, rowsWritten, docs };
      });
      // Issue row 6 (row, id autoindex, UNIQUE (project_id, number), 3 indexes) and its FTS5 document 1.
      expect(r.rowsWritten).toBe(SEED_ISSUE_ROWS_MAX * 7);
      expect(r.docs).toBe((run + 1) * SEED_ISSUE_ROWS_MAX);
      if (run > 0) times.push(r.ms);
    }
    const sorted = [...times].sort((x, y) => x - y);
    const label = `seed batches of ${SEED_ISSUE_ROWS_MAX} issues (ms): ${sorted.map((t) => t.toFixed(2)).join(", ")}`;
    expect(sorted.reduce((a, b) => a + b, 0), label).toBeGreaterThan(0);
    expect(sorted[RUNS - 2], label).toBeLessThanOrEqual(DESIGN_LINE_MS);
  });
});
