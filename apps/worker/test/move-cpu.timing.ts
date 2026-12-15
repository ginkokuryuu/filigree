// Task 3.10: an `issue.move` at its cap, timed as the whole event the object runs for it, as bulk-cpu.timing.ts does
// for the bulk bar: the parse, apply (the issue, every child's `project_id`, an insert and a delete in `sync_log` per
// logged child) and the broadcast to three caught-up sockets. `TX_MAX_OPS` counts a move as one op, so its cost is
// bounded by `ISSUE_MOVE_MAX_CHILDREN` instead. The worst child is a logged one (a comment, label link or attachment:
// 3 rows and 2 changes each; an activity row is 1 row and no change), so the issue carries the cap in logged children.
// Wall time here is CPU time on this machine (no I/O in the event; the clock is checked to move). Of 9 timed runs after
// a warm-up, the 8th fastest must be at or under the 7 ms design line (decision 0002), under the 10 ms limit.
import { env, runInDurableObject } from "cloudflare:test";
import { ISSUE_MOVE_MAX_CHILDREN, PROTOCOL_VERSION, workspaceObjectName, type Actor, type Transaction } from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import type { WorkspaceObject } from "../src/workspace/object";
import { addMember, addProject, createWorkspace, okSubmit, openSocket, signIn, type TestSocket } from "./helpers";

const DESIGN_LINE_MS = 7;
const RUNS = 9;
const as = (userId: string): Actor => ({ userId, via: "Claude Code" });
const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

describe("issue.move CPU", { retry: 2 }, () => {
  it("moving an issue with the maximum children stays under 10 ms", async () => {
    const owner = uid("owner");
    const { workspaceId, projectId } = await createWorkspace(owner);
    const stub = workspaceStub(env, workspaceId);
    const other = await addProject(workspaceId, "API", "workspace");
    const cookies = [(await signIn(owner)).cookie, await addMember(workspaceId, uid("b")), await addMember(workspaceId, uid("c"))];
    const issueId = crypto.randomUUID();
    await okSubmit(stub, as(owner), { id: crypto.randomUUID(), projectId, ops: [{ kind: "issue.create", issueId, projectId, title: "Moved around" }] });
    // The cap in children: mostly comments of a realistic length, plus label links and attachments (rows only).
    const labels = 20;
    const attachments = 20;
    const comments = ISSUE_MOVE_MAX_CHILDREN - labels - attachments;
    const { states } = await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      for (let i = 0; i < comments; i++) {
        sql.exec(
          "INSERT INTO comments (id, issue_id, project_id, author_id, via, body, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)",
          crypto.randomUUID(),
          issueId,
          projectId,
          owner,
          `Comment ${i}: ${"a realistic comment with a few sentences of text in it. ".repeat(4)}`,
          i,
          i,
        );
      }
      for (let i = 0; i < labels; i++) {
        const labelId = crypto.randomUUID();
        sql.exec("INSERT INTO labels (id, name, color, archived_at) VALUES (?, ?, 'red', NULL)", labelId, `Label ${i}`);
        sql.exec("INSERT INTO issue_labels (issue_id, label_id, project_id) VALUES (?, ?, ?)", issueId, labelId, projectId);
      }
      for (let i = 0; i < attachments; i++) {
        sql.exec(
          `INSERT INTO attachments (id, issue_id, project_id, name, content_type, size, uploader_id, created_at, removed_at)
           VALUES (?, ?, ?, ?, 'image/png', 1000, ?, ?, NULL)`,
          crypto.randomUUID(),
          issueId,
          projectId,
          `shot-${i}.png`,
          owner,
          i,
        );
      }
      const stateIn = (p: string) => sql.exec<{ id: string }>("SELECT id FROM workflow_states WHERE project_id = ? ORDER BY position LIMIT 1", p).one().id;
      return { states: { [projectId]: stateIn(projectId), [other]: stateIn(other) } };
    });
    const end = await runInDurableObject(stub, (_i, state) => state.storage.sql.exec<{ s: number }>("SELECT max(sync_id) AS s FROM sync_log").one().s);
    const sockets: TestSocket[] = [];
    for (const cookie of cookies) {
      const sock = await openSocket(workspaceId, cookie);
      sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(workspaceId), lastSyncId: end });
      await sock.next((m) => m.t === "caught-up");
      sockets.push(sock);
    }

    const times: number[] = [];
    let at = projectId;
    for (let run = 0; run < RUNS + 1; run++) {
      const to = at === projectId ? other : projectId;
      const t: Transaction = { id: crypto.randomUUID(), projectId: null, ops: [{ kind: "issue.move", issueId, toProjectId: to, stateId: states[to]! }] };
      const r = await runInDurableObject(stub, async (instance) => {
        const start = performance.now();
        const result = await (instance as WorkspaceObject).submit(as(owner), t);
        return { ms: performance.now() - start, result };
      });
      if (!r.result.ok) throw new Error(`rejected: ${r.result.code} ${r.result.message}`);
      // The issue and each logged child: an insert under the target and a delete under the source.
      expect(r.result.changes).toHaveLength(2 * (1 + ISSUE_MOVE_MAX_CHILDREN));
      at = to;
      if (run > 0) times.push(r.ms);
    }
    for (const sock of sockets) sock.close();
    const sorted = [...times].sort((x, y) => x - y);
    const runs = `runs (ms): ${sorted.map((x) => x.toFixed(2)).join(", ")}`;
    console.log(`issue.move with ${ISSUE_MOVE_MAX_CHILDREN} children (${comments} comments, ${labels} labels, ${attachments} attachments): ${runs}`);
    expect(sorted.reduce((a, b) => a + b, 0), runs).toBeGreaterThan(0);
    expect(sorted[RUNS - 2], runs).toBeLessThanOrEqual(DESIGN_LINE_MS);
  });
});
