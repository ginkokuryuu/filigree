// Task 4.6: bulk edits on Cloudflare Workflows (500 issues -> 25 transactions at TX_MAX_OPS = 20).
// Restricted to non-text fields (stateId / stateName, assigneeId, priority); bulk delete is never offered.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { parseQuery } from "@filigree/query";
import { TX_MAX_OPS, type Actor, type Op, type Transaction } from "@filigree/sync";

type IssuePatch = Extract<Op, { kind: "issue.update" }>["patch"];
import type { Env } from "../env";
import { listWorkflowStates, searchAcrossProjects, workspaceStub } from "../workspace/cross-project";

export type BulkPatch = {
  stateId?: string;
  stateName?: string;
  assigneeId?: string | null;
  priority?: 0 | 1 | 2 | 3 | 4;
};

export type BulkEditWorkflowParams = {
  workspaceId: string;
  actorId: string;
  query: string;
  patch: BulkPatch;
};

export type BulkEditResult = {
  matched: number;
  updated: number;
  transactions: number;
};

/**
 * Collects all matching issues for `query` (grouped by projectId), resolves `stateName` per project when given,
 * and submits project-scope `issue.update` transactions of at most `TX_MAX_OPS` (20) issues each.
 */
export async function runBulkEdit(env: Env, params: BulkEditWorkflowParams): Promise<BulkEditResult> {
  const parsed = parseQuery(params.query);
  if (!parsed.ok) throw new Error(`invalid query: ${parsed.error.message}`);

  const actor: Actor = { userId: params.actorId, via: null };
  const byProject = new Map<string, string[]>();
  let matched = 0;
  let cursor: string | null = null;

  do {
    const page = await searchAcrossProjects(env, params.workspaceId, actor, parsed.ast, {
      projectIds: null,
      cursor,
    });
    if ("error" in page) throw new Error(`bulk search refused: ${page.error}`);
    for (const issue of page.issues) {
      let list = byProject.get(issue.projectId);
      if (list === undefined) {
        list = [];
        byProject.set(issue.projectId, list);
      }
      list.push(issue.id);
      matched++;
    }
    cursor = page.nextCursor;
  } while (cursor !== null);

  if (matched === 0) return { matched: 0, updated: 0, transactions: 0 };

  // Resolve stateName per project if provided.
  const stateByProject = new Map<string, string>();
  if (params.patch.stateName !== undefined) {
    const targetName = params.patch.stateName.trim().toLowerCase();
    const projects = await workspaceStub(env, params.workspaceId).listProjects(params.actorId, null);
    if (!("error" in projects)) {
      const keyById = new Map(projects.items.map((p) => [p.id, p.key]));
      for (const projectId of byProject.keys()) {
        const key = keyById.get(projectId);
        if (!key) continue;
        const states = await listWorkflowStates(env, params.workspaceId, params.actorId, key, null);
        if ("error" in states) continue;
        const hit = states.items.find((s) => s.name.trim().toLowerCase() === targetName);
        if (hit) stateByProject.set(projectId, hit.id);
      }
    }
  }

  const ws = workspaceStub(env, params.workspaceId);
  let updated = 0;
  let transactions = 0;

  for (const [projectId, issueIds] of byProject) {
    const patch: IssuePatch = {};
    if (params.patch.stateId !== undefined) patch.stateId = params.patch.stateId;
    else if (params.patch.stateName !== undefined) {
      const resolved = stateByProject.get(projectId);
      if (resolved === undefined) continue;
      patch.stateId = resolved;
    }
    if (params.patch.assigneeId !== undefined) patch.assigneeId = params.patch.assigneeId;
    if (params.patch.priority !== undefined) patch.priority = params.patch.priority;
    if (Object.keys(patch).length === 0) continue;

    for (let i = 0; i < issueIds.length; i += TX_MAX_OPS) {
      const batch = issueIds.slice(i, i + TX_MAX_OPS);
      const ops: Op[] = batch.map((issueId) => ({ kind: "issue.update", issueId, patch }));
      const tx: Transaction = { id: crypto.randomUUID(), projectId, ops };
      const res = await ws.submit(actor, tx);
      if (res.ok) {
        updated += batch.length;
        transactions++;
      }
    }
  }

  return { matched, updated, transactions };
}

/** Cloudflare Workflow entrypoint for bulk edits (Task 4.6). */
export class BulkEditWorkflow extends WorkflowEntrypoint<Env, BulkEditWorkflowParams> {
  override async run(event: WorkflowEvent<BulkEditWorkflowParams>, step: WorkflowStep): Promise<BulkEditResult> {
    return step.do("run-bulk-edit", () => runBulkEdit(this.env, event.payload));
  }
}
