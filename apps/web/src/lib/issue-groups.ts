// The issue list's grouping by workflow state: the entries behind the strip of states and the groups
// of the list. Pure functions over store rows, so they are unit-tested without rendering.
import type { WorkflowState, WorkflowStateCategory } from "@filigree/domain";
import type { StateLook } from "@/lib/state-look";
import type { IssueView, WorkspaceStore } from "@/store/workspace-store";

/** The strip's order: the workflow, start to finish. */
export const WORKFLOW: WorkflowStateCategory[] = ["backlog", "unstarted", "started", "completed", "canceled"];
/** The groups' order: work in hand first. */
export const GROUP_ORDER: WorkflowStateCategory[] = ["started", "unstarted", "backlog", "completed", "canceled"];

/**
 * One state in the strip and one group in the list. Across projects ("All issues"), states with the
 * same name and category are one entry: `states` holds each project's state, sorted by position (ties
 * keep the order the store lists them in).
 */
export interface StateEntry {
  id: string;
  name: string;
  category: WorkflowStateCategory;
  position: number;
  states: WorkflowState[];
  issues: IssueView[];
}

/** The id of the group that holds issues whose state is not in the store yet. */
export const UNKNOWN_STATE = "unknown";

/** Issues handled between two yields of a stepped pass (`legendSteps`, `groupIssueSteps`): about a millisecond on a phone. */
export const STEP_CHUNK = 1000;

/** Runs a stepped computation through at once. */
export function runSteps<T>(steps: Generator<void, T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done === true) return step.value;
  }
}

/**
 * The entries for these states, each with its issues (in the order given). An issue whose state is not
 * in the store yet (first load) goes to an "Unknown state" entry, last, so no issue is dropped.
 */
export function legendOf(states: readonly WorkflowState[], issues: readonly IssueView[]): StateEntry[] {
  return runSteps(legendSteps(states, issues));
}

/** `legendOf` in steps: it yields every `STEP_CHUNK` issues, so idle-time preparation stays in short steps. */
export function* legendSteps(states: readonly WorkflowState[], issues: readonly IssueView[]): Generator<void, StateEntry[]> {
  const entries = new Map<string, StateEntry>();
  const byState = new Map<string, StateEntry>();
  for (const s of [...states].sort((a, b) => a.position - b.position)) {
    const id = `${s.category}:${s.name}`;
    let entry = entries.get(id);
    if (entry === undefined) {
      entry = { id, name: s.name, category: s.category, position: s.position, states: [], issues: [] };
      entries.set(id, entry);
    }
    entry.states.push(s);
    byState.set(s.id, entry);
  }
  const orphans: StateEntry = {
    id: UNKNOWN_STATE,
    name: "Unknown state",
    category: "backlog",
    position: Infinity,
    states: [],
    issues: [],
  };
  for (let i = 0; i < issues.length; i++) {
    const issue = issues[i]!;
    (byState.get(issue.stateId) ?? orphans).issues.push(issue);
    if ((i + 1) % STEP_CHUNK === 0) yield;
  }
  return orphans.issues.length > 0 ? [...entries.values(), orphans] : [...entries.values()];
}

/** A comparator: by category in `order`, then by position. */
export const byOrder = (order: WorkflowStateCategory[]) => (a: StateEntry, b: StateEntry) =>
  order.indexOf(a.category) - order.indexOf(b.category) || a.position - b.position;

/**
 * The state a group's "+" creates in: the current project's state when a project is open; otherwise
 * the state of the first active project (in `activeProjectIds` order) that has one. Undefined when no
 * active project has this state.
 */
export function newIssueTarget(
  entry: StateEntry,
  currentProjectId: string | undefined,
  activeProjectIds: readonly string[],
): WorkflowState | undefined {
  if (currentProjectId !== undefined) return entry.states.find((s) => s.projectId === currentProjectId);
  for (const projectId of activeProjectIds) {
    const state = entry.states.find((s) => s.projectId === projectId);
    if (state !== undefined) return state;
  }
  return undefined;
}

/**
 * The symbol look of an entry: the look of its first state (an entry merges same-named states, which
 * look alike), or undefined while the store has none.
 */
export function entryLook(store: Pick<WorkspaceStore, "stateLook">, entry: StateEntry): StateLook | undefined {
  const first = entry.states[0];
  return first === undefined ? undefined : store.stateLook(first.id);
}
