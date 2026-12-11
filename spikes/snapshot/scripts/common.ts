// Shared bits for the spike's Node scripts (run with Node 26's built-in type stripping).
import { generateWorkspace, PRESETS } from "../../../tools/seed/src/generate.ts";
import type { ActivityRow, IssueRow } from "../../../tools/seed/src/generate.ts";

export const BASE = process.env.SPIKE_URL ?? "";
export const KEY = process.env.SPIKE_KEY ?? "";
/** Labels every request and ledger entry, so this run's data cannot mix with an earlier run's. */
export const RUN_ID = process.env.RUN_ID ?? "";
if (!BASE || !KEY || !RUN_ID) throw new Error("set SPIKE_URL, SPIKE_KEY and RUN_ID");

export async function call(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("x-spike-key", KEY);
  return fetch(`${BASE}${path}`, { ...init, headers });
}

/** The 10 Task 1.5 columns (the seed also has `priority`, which arrives in Task 2.1). */
export type Issue15 = Omit<IssueRow, "priority">;
export const toIssue15 = ({ priority: _p, ...rest }: IssueRow): Issue15 => rest;

/**
 * Project 0 ("WEB") of the deterministic `large` preset: its 5,000 issues and their activity, plus all
 * 8 project ids of the preset (the visibility filter a member of every project would send).
 */
export function webProject(): { projectId: string; allProjectIds: string[]; issues: IssueRow[]; activity: ActivityRow[] } {
  const ws = generateWorkspace(PRESETS.large);
  const project = ws.projects[0];
  if (!project) throw new Error("no project");
  return {
    projectId: project.id,
    allProjectIds: ws.projects.map((p) => p.id),
    issues: ws.issues.filter((i) => i.project_id === project.id),
    activity: ws.activity.filter((a) => a.project_id === project.id),
  };
}

/** Issues loaded into the object: WEB-1..WEB-2500 (2,500 x 6 rows written = 15,000). */
export const ISSUES_LOADED = 2500;
/** sync_log layout: sync_id 1..2500 are insert Changes (full issue row), 2501..5000 are update Changes (2 rows written each: the row plus sqlite_sequence). */
export const SYNCLOG_INSERTS = 2500;
export const SYNCLOG_UPDATES = 2500;
