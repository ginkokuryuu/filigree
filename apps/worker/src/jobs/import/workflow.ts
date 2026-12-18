// Task 4.5: Jira CSV, YouTrack JSON, and Filigree JSONL import on Cloudflare Workflows.
// Never uses R2 (Global Constraints, 2026-12-13). Submits with `via: "import"` so notifications are suppressed
// (user ruling 2026-12-18). Deterministic IDs from sourceId make re-running an import idempotent via `applied_tx`.
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import { labelNameKey } from "@filigree/domain";

const ISSUE_TITLE_MAX = 500;
import {
  ISSUE_INDEXED_MAX_BYTES,
  TX_MAX_BYTES,
  TX_MAX_CREATES,
  TX_MAX_INDEXED_BYTES_SEVERAL,
  TX_MAX_OPS,
  utf8Length,
  type Actor,
  type Op,
  type Transaction,
} from "@filigree/sync";
import type { Env } from "../../env";
import { listLabels, listMembers, listWorkflowStates, workspaceStub } from "../../workspace/cross-project";
import {
  deterministicUuid,
  IMPORT_CHUNK_SIZE,
  type ImportedIssue,
  type ImportJob,
  type ImportRowError,
  type ImportSource,
} from "./types";

export type ImportWorkflowParams = {
  jobId: string;
  workspaceId: string;
  projectId: string;
  actorId: string;
  source: ImportSource;
  issues: ImportedIssue[];
  parseErrors: ImportRowError[];
};

const MAX_ERRORS_STORED = 200;
const COMMENT_BODY_MAX = 20_000;

/** Truncates a UTF-8 string so its UTF-8 byte length is at most `maxBytes` without splitting surrogate pairs. */
function truncateUtf8(s: string, maxBytes: number): string {
  if (utf8Length(s) <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (utf8Length(s.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, lo);
}

/** Looks up workspace members' lowercase emails in D1 to map `assigneeEmail` → `userId`. */
async function loadMemberEmailMap(env: Env, workspaceId: string, actorId: string): Promise<Map<string, string>> {
  const membersPage = await listMembers(env, workspaceId, actorId, null);
  if ("error" in membersPage) return new Map();
  const memberIds = membersPage.items.map((m) => m.id);
  if (memberIds.length === 0) return new Map();

  const byEmail = new Map<string, string>();
  // Query D1 in small batches to stay well under SQLite's bind parameter limit.
  for (let i = 0; i < memberIds.length; i += 50) {
    const slice = memberIds.slice(i, i + 50);
    const placeholders = slice.map(() => "?").join(", ");
    const res = await env.DB.prepare(`SELECT id, email FROM user WHERE id IN (${placeholders})`)
      .bind(...slice)
      .all<{ id: string; email: string }>();
    for (const row of res.results) {
      if (row.email) byEmail.set(row.email.trim().toLowerCase(), row.id);
    }
  }
  return byEmail;
}

/** Loads the target project's workflow states (by lowercase name) plus the fallback Backlog/unstarted state ID. */
async function loadProjectStates(
  env: Env,
  workspaceId: string,
  projectId: string,
  actorId: string,
): Promise<{ byName: Map<string, string>; fallbackStateId: string } | null> {
  const projects = await workspaceStub(env, workspaceId).listProjects(actorId, null);
  if ("error" in projects) return null;
  const project = projects.items.find((p) => p.id === projectId);
  if (!project) return null;

  const statesPage = await listWorkflowStates(env, workspaceId, actorId, project.key, null);
  if ("error" in statesPage || statesPage.items.length === 0) return null;

  const byName = new Map<string, string>();
  let backlogId: string | undefined;
  let firstUnstartedId: string | undefined;
  for (const s of statesPage.items) {
    byName.set(s.name.trim().toLowerCase(), s.id);
    if (s.name.trim().toLowerCase() === "backlog") backlogId = s.id;
    if (firstUnstartedId === undefined && s.category === "unstarted") firstUnstartedId = s.id;
  }
  const fallbackStateId = backlogId ?? firstUnstartedId ?? statesPage.items[0]!.id;
  return { byName, fallbackStateId };
}

/** Ensures all label names referenced by `issues` exist in the workspace, returning `labelNameKey(name) -> labelId`. */
async function ensureLabels(
  env: Env,
  workspaceId: string,
  actor: Actor,
  issues: readonly ImportedIssue[],
): Promise<Map<string, string>> {
  const existing = await listLabels(env, workspaceId, actor.userId, null);
  const byKey = new Map<string, string>();
  if (!("error" in existing)) {
    for (const l of existing.items) byKey.set(labelNameKey(l.name), l.id);
  }

  const missing: { key: string; name: string }[] = [];
  for (const issue of issues) {
    for (const raw of issue.labels ?? []) {
      const name = raw.trim().slice(0, 50);
      if (name === "") continue;
      const key = labelNameKey(name);
      if (!byKey.has(key) && !missing.some((m) => m.key === key)) {
        missing.push({ key, name });
      }
    }
  }
  if (missing.length === 0) return byKey;

  const ws = workspaceStub(env, workspaceId);
  for (let i = 0; i < missing.length; i += TX_MAX_OPS) {
    const batch = missing.slice(i, i + TX_MAX_OPS);
    const ops: Op[] = [];
    for (const m of batch) {
      const labelId = await deterministicUuid(`import:${workspaceId}:label`, m.key);
      ops.push({ kind: "label.create", labelId, name: m.name, color: "grey" });
      byKey.set(m.key, labelId);
    }
    const txId = await deterministicUuid(`import:${workspaceId}:label-tx`, batch.map((b) => b.key).join("|"));
    const tx: Transaction = { id: txId, projectId: null, ops };
    const res = await ws.submit(actor, tx);
    if (!res.ok) {
      // If a label already existed (race or concurrent chunk), reload label map.
      const refreshed = await listLabels(env, workspaceId, actor.userId, null);
      if (!("error" in refreshed)) {
        for (const l of refreshed.items) byKey.set(labelNameKey(l.name), l.id);
      }
    }
  }
  return byKey;
}

/**
 * Runs one chunk of up to `IMPORT_CHUNK_SIZE` issues into `projectId`, submitting idempotent transactions
 * with `via: "import"` (suppressing notifications) and respecting all Phase 3 transaction caps.
 */
export async function importChunk(
  env: Env,
  params: {
    workspaceId: string;
    projectId: string;
    actorId: string;
    source: ImportSource;
    issues: readonly ImportedIssue[];
    emailMap: ReadonlyMap<string, string>;
    stateMap: { byName: ReadonlyMap<string, string>; fallbackStateId: string };
    labelMap: ReadonlyMap<string, string>;
  },
): Promise<{ imported: number; skipped: number; errors: ImportRowError[] }> {
  const actor: Actor = { userId: params.actorId, via: "import" };
  const ns = `import:${params.workspaceId}:${params.projectId}:${params.source}`;
  const ws = workspaceStub(env, params.workspaceId);

  let imported = 0;
  let skipped = 0;
  const errors: ImportRowError[] = [];

  type PreparedIssue = {
    sourceId: string;
    issueId: string;
    op: Extract<Op, { kind: "issue.create" }>;
    indexedBytes: number;
    labelIds: string[];
    comments: { commentId: string; body: string }[];
  };

  const prepared: PreparedIssue[] = [];
  for (let i = 0; i < params.issues.length; i++) {
    const raw = params.issues[i]!;
    const title = raw.title.trim().slice(0, ISSUE_TITLE_MAX);
    if (title === "") {
      skipped++;
      errors.push({ row: i + 1, message: "empty title" });
      continue;
    }
    const titleBytes = utf8Length(title);
    const maxDescBytes = Math.max(0, ISSUE_INDEXED_MAX_BYTES - titleBytes);
    const description = truncateUtf8(raw.description ?? "", maxDescBytes);
    const indexedBytes = titleBytes + utf8Length(description);

    const issueId = await deterministicUuid(ns, `issue:${raw.sourceId}`);
    const stateId =
      (raw.stateName ? params.stateMap.byName.get(raw.stateName.trim().toLowerCase()) : undefined) ??
      params.stateMap.fallbackStateId;
    const assigneeId = raw.assigneeEmail ? (params.emailMap.get(raw.assigneeEmail.trim().toLowerCase()) ?? null) : null;

    const labelIds: string[] = [];
    for (const name of raw.labels ?? []) {
      const id = params.labelMap.get(labelNameKey(name.trim()));
      if (id && !labelIds.includes(id)) labelIds.push(id);
    }

    const comments: { commentId: string; body: string }[] = [];
    for (let c = 0; c < (raw.comments?.length ?? 0); c++) {
      const body = truncateUtf8(raw.comments![c]!.body.trim(), COMMENT_BODY_MAX);
      if (body === "") continue;
      const commentId = await deterministicUuid(ns, `comment:${raw.sourceId}:${c}`);
      comments.push({ commentId, body });
    }

    prepared.push({
      sourceId: raw.sourceId,
      issueId,
      op: {
        kind: "issue.create",
        issueId,
        projectId: params.projectId,
        title,
        description,
        stateId,
        assigneeId,
        priority: raw.priority ?? 0,
      },
      indexedBytes,
      labelIds,
      comments,
    });
  }

  // 1. Submit issue.create batches respecting TX_MAX_CREATES (10), TX_MAX_INDEXED_BYTES_SEVERAL (8,000), and TX_MAX_BYTES.
  let idx = 0;
  while (idx < prepared.length) {
    const batch: PreparedIssue[] = [];
    let batchIndexed = 0;
    let batchApproxBytes = 256;

    while (idx < prepared.length && batch.length < TX_MAX_CREATES) {
      const next = prepared[idx]!;
      const opBytes = next.indexedBytes + 256;
      if (batch.length > 0 && (batchIndexed + next.indexedBytes > TX_MAX_INDEXED_BYTES_SEVERAL || batchApproxBytes + opBytes > TX_MAX_BYTES - 4096)) {
        break;
      }
      batch.push(next);
      batchIndexed += next.indexedBytes;
      batchApproxBytes += opBytes;
      idx++;
      // If this single issue exceeds TX_MAX_INDEXED_BYTES_SEVERAL, it must go alone.
      if (next.indexedBytes > TX_MAX_INDEXED_BYTES_SEVERAL) break;
    }

    const txId = await deterministicUuid(ns, `create-tx:${batch.map((b) => b.sourceId).join("|")}`);
    const tx: Transaction = {
      id: txId,
      projectId: params.projectId,
      ops: batch.map((b) => b.op),
    };
    const res = await ws.submit(actor, tx);
    if (res.ok) {
      imported += batch.length;
    } else {
      // Fall back to per-issue submits so one bad row doesn't fail the whole batch.
      for (const item of batch) {
        const singleTxId = await deterministicUuid(ns, `create-single:${item.sourceId}`);
        const r = await ws.submit(actor, { id: singleTxId, projectId: params.projectId, ops: [item.op] });
        if (r.ok) imported++;
        else {
          skipped++;
          errors.push({ row: 0, message: `${item.sourceId}: ${r.message}` });
        }
      }
    }
  }

  // 2. Submit follow-up ops (issue.addLabel + comment.create) in batches of at most TX_MAX_OPS (20) and TX_MAX_BYTES.
  const followUps: { key: string; op: Op; approxBytes: number }[] = [];
  for (const item of prepared) {
    for (const labelId of item.labelIds) {
      followUps.push({
        key: `lbl:${item.sourceId}:${labelId}`,
        op: { kind: "issue.addLabel", issueId: item.issueId, labelId },
        approxBytes: 128,
      });
    }
    for (let c = 0; c < item.comments.length; c++) {
      const comment = item.comments[c]!;
      followUps.push({
        key: `cmt:${item.sourceId}:${c}`,
        op: { kind: "comment.create", commentId: comment.commentId, issueId: item.issueId, body: comment.body },
        approxBytes: utf8Length(comment.body) + 160,
      });
    }
  }

  let fIdx = 0;
  while (fIdx < followUps.length) {
    const batch: typeof followUps = [];
    let approxBytes = 256;
    while (fIdx < followUps.length && batch.length < TX_MAX_OPS) {
      const next = followUps[fIdx]!;
      if (batch.length > 0 && approxBytes + next.approxBytes > TX_MAX_BYTES - 4096) break;
      batch.push(next);
      approxBytes += next.approxBytes;
      fIdx++;
    }
    const txId = await deterministicUuid(ns, `followup-tx:${batch.map((b) => b.key).join("|")}`);
    await ws.submit(actor, { id: txId, projectId: params.projectId, ops: batch.map((b) => b.op) });
  }

  return { imported, skipped, errors };
}

/** Runs an entire import job in chunks of `IMPORT_CHUNK_SIZE`, updating `import_jobs` after each chunk. */
export async function runImportJob(env: Env, params: ImportWorkflowParams): Promise<ImportJob> {
  const ws = workspaceStub(env, params.workspaceId);
  const now = Date.now();
  const baseJob: ImportJob = {
    id: params.jobId,
    source: params.source,
    projectId: params.projectId,
    actorId: params.actorId,
    status: "running",
    total: params.issues.length + params.parseErrors.length,
    imported: 0,
    skipped: params.parseErrors.length,
    errors: params.parseErrors.slice(0, MAX_ERRORS_STORED),
    createdAt: now,
    updatedAt: now,
  };
  await ws.upsertImportJob(baseJob);

  const stateMap = await loadProjectStates(env, params.workspaceId, params.projectId, params.actorId);
  if (stateMap === null) {
    const failed: ImportJob = {
      ...baseJob,
      status: "failed",
      errors: [...baseJob.errors, { row: 0, message: "project not found or not accessible" }].slice(0, MAX_ERRORS_STORED),
      updatedAt: Date.now(),
    };
    await ws.upsertImportJob(failed);
    return failed;
  }

  const emailMap = await loadMemberEmailMap(env, params.workspaceId, params.actorId);
  const labelMap = await ensureLabels(env, params.workspaceId, { userId: params.actorId, via: "import" }, params.issues);

  let imported = 0;
  let skipped = params.parseErrors.length;
  const errors: ImportRowError[] = [...params.parseErrors];

  for (let i = 0; i < params.issues.length; i += IMPORT_CHUNK_SIZE) {
    const chunk = params.issues.slice(i, i + IMPORT_CHUNK_SIZE);
    const res = await importChunk(env, {
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      actorId: params.actorId,
      source: params.source,
      issues: chunk,
      emailMap,
      stateMap,
      labelMap,
    });
    imported += res.imported;
    skipped += res.skipped;
    if (errors.length < MAX_ERRORS_STORED) {
      errors.push(...res.errors.slice(0, MAX_ERRORS_STORED - errors.length));
    }
    await ws.upsertImportJob({
      ...baseJob,
      status: "running",
      imported,
      skipped,
      errors: errors.slice(0, MAX_ERRORS_STORED),
      updatedAt: Date.now(),
    });
  }

  const done: ImportJob = {
    ...baseJob,
    status: "done",
    imported,
    skipped,
    errors: errors.slice(0, MAX_ERRORS_STORED),
    updatedAt: Date.now(),
  };
  await ws.upsertImportJob(done);
  return done;
}

/** Cloudflare Workflow entrypoint for Jira CSV, YouTrack JSON, and Filigree JSONL imports (Task 4.5). */
export class ImportWorkflow extends WorkflowEntrypoint<Env, ImportWorkflowParams> {
  override async run(event: WorkflowEvent<ImportWorkflowParams>, step: WorkflowStep): Promise<ImportJob> {
    const p = event.payload;
    const now = Date.now();
    const baseJob: ImportJob = {
      id: p.jobId,
      source: p.source,
      projectId: p.projectId,
      actorId: p.actorId,
      status: "running",
      total: p.issues.length + p.parseErrors.length,
      imported: 0,
      skipped: p.parseErrors.length,
      errors: p.parseErrors.slice(0, MAX_ERRORS_STORED),
      createdAt: now,
      updatedAt: now,
    };

    const meta = await step.do("prepare-import", async () => {
      const ws = workspaceStub(this.env, p.workspaceId);
      await ws.upsertImportJob(baseJob);
      const stateMap = await loadProjectStates(this.env, p.workspaceId, p.projectId, p.actorId);
      if (stateMap === null) return null;
      const emailMap = await loadMemberEmailMap(this.env, p.workspaceId, p.actorId);
      const labelMap = await ensureLabels(this.env, p.workspaceId, { userId: p.actorId, via: "import" }, p.issues);
      return {
        states: [...stateMap.byName.entries()],
        fallbackStateId: stateMap.fallbackStateId,
        emails: [...emailMap.entries()],
        labels: [...labelMap.entries()],
      };
    });

    if (meta === null) {
      const failed: ImportJob = {
        ...baseJob,
        status: "failed",
        errors: [...baseJob.errors, { row: 0, message: "project not found or not accessible" }].slice(0, MAX_ERRORS_STORED),
        updatedAt: Date.now(),
      };
      await step.do("mark-failed", async () => {
        await workspaceStub(this.env, p.workspaceId).upsertImportJob(failed);
      });
      return failed;
    }

    let imported = 0;
    let skipped = p.parseErrors.length;
    const errors: ImportRowError[] = [...p.parseErrors];

    for (let i = 0; i < p.issues.length; i += IMPORT_CHUNK_SIZE) {
      const chunkIndex = Math.floor(i / IMPORT_CHUNK_SIZE);
      const chunk = p.issues.slice(i, i + IMPORT_CHUNK_SIZE);
      const res = await step.do(`import-chunk-${chunkIndex}`, async () => {
        const out = await importChunk(this.env, {
          workspaceId: p.workspaceId,
          projectId: p.projectId,
          actorId: p.actorId,
          source: p.source,
          issues: chunk,
          emailMap: new Map(meta.emails),
          stateMap: { byName: new Map(meta.states), fallbackStateId: meta.fallbackStateId },
          labelMap: new Map(meta.labels),
        });
        await workspaceStub(this.env, p.workspaceId).upsertImportJob({
          ...baseJob,
          status: "running",
          imported: imported + out.imported,
          skipped: skipped + out.skipped,
          errors: [...errors, ...out.errors].slice(0, MAX_ERRORS_STORED),
          updatedAt: Date.now(),
        });
        return out;
      });
      imported += res.imported;
      skipped += res.skipped;
      if (errors.length < MAX_ERRORS_STORED) {
        errors.push(...res.errors.slice(0, MAX_ERRORS_STORED - errors.length));
      }
    }

    const done: ImportJob = {
      ...baseJob,
      status: "done",
      imported,
      skipped,
      errors: errors.slice(0, MAX_ERRORS_STORED),
      updatedAt: Date.now(),
    };
    await step.do("finish-import", async () => {
      await workspaceStub(this.env, p.workspaceId).upsertImportJob(done);
    });
    return done;
  }
}
