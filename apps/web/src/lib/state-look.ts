import type { WorkflowState, WorkflowStateCategory } from "@filigree/domain";

/** How a workflow state's symbol is drawn: its category, the fill of a started circle, and its tone. */
export interface StateLook {
  category: WorkflowStateCategory;
  /** The fraction of a turn a started state's wedge fills; ignored by the other categories. */
  fill: number;
  tone: "default" | "feedback";
}

const nameKey = (name: string): string => name.trim().toLowerCase();

/** A state named Feedback (any case) that is in progress is drawn in contour. */
export const isFeedback = (name: string, category: WorkflowStateCategory): boolean =>
  category === "started" && nameKey(name) === "feedback";

/**
 * The look of every state. A started state fills `(i + 1) / (n + 1)` of the circle: `i` is its index
 * among its project's started states and `n` their count. Started states are counted by distinct name
 * (case-insensitive), ordered by their lowest position and then by id, so a project that holds
 * duplicates (a seeded workspace) looks like a real one. Duplicates share one look.
 */
export function computeStateLooks(source: Iterable<WorkflowState>): Map<string, StateLook> {
  const states = [...source];
  // project -> distinct started name -> its lowest (position, id)
  const started = new Map<string, Map<string, { position: number; id: string }>>();
  for (const s of states) {
    if (s.category !== "started") continue;
    let names = started.get(s.projectId);
    if (names === undefined) started.set(s.projectId, (names = new Map()));
    const key = nameKey(s.name);
    const low = names.get(key);
    if (low === undefined || s.position < low.position || (s.position === low.position && s.id < low.id)) {
      names.set(key, { position: s.position, id: s.id });
    }
  }
  const fills = new Map<string, number>();
  for (const [projectId, names] of started) {
    const ordered = [...names.entries()].sort(([, a], [, b]) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    ordered.forEach(([key], i) => fills.set(`${projectId}\u0000${key}`, (i + 1) / (ordered.length + 1)));
  }
  const looks = new Map<string, StateLook>();
  for (const s of states) {
    if (s.category !== "started") {
      looks.set(s.id, { category: s.category, fill: 0.5, tone: "default" });
      continue;
    }
    const fill = fills.get(`${s.projectId}\u0000${nameKey(s.name)}`) ?? 0.5;
    looks.set(s.id, { category: "started", fill, tone: isFeedback(s.name, s.category) ? "feedback" : "default" });
  }
  return looks;
}
