import type { WorkflowState, WorkflowStateCategory } from "@filigree/domain";
import { describe, expect, it } from "vitest";
import type { IssueView } from "@/store/workspace-store";
import { byOrder, GROUP_ORDER, legendOf, newIssueTarget, UNKNOWN_STATE, WORKFLOW } from "./issue-groups";
import { LABEL_KEYS, projectSwatch } from "./legend";

const DEFAULTS: [string, WorkflowStateCategory][] = [
  ["Backlog", "backlog"],
  ["Todo", "unstarted"],
  ["In Progress", "started"],
  ["Done", "completed"],
  ["Canceled", "canceled"],
];

/** A project's default workflow states, with ids `<project>-<category>`. */
function statesOf(projectId: string): WorkflowState[] {
  return DEFAULTS.map(([name, category], i) => ({ id: `${projectId}-${category}`, projectId, name, category, position: i + 1 }));
}

function issue(id: string, projectId: string, stateId: string, createdAt = 0): IssueView {
  return {
    id,
    projectId,
    number: 1,
    key: `${projectId.toUpperCase()}-1`,
    pending: false,
    title: id,
    description: "",
    stateId,
    assigneeId: null,
    creatorId: "u1",
    createdAt,
    updatedAt: createdAt,
    priority: 0,
    sortOrder: null,
    deletedAt: null,
    deletedBy: null,
    archivedAt: null,
  };
}

const names = (entries: { name: string }[]) => entries.map((e) => e.name);

describe("legendOf", () => {
  it("puts each issue under its state, keeping the order the issues are given in", () => {
    const entries = legendOf(statesOf("web"), [
      issue("a", "web", "web-started", 3),
      issue("b", "web", "web-unstarted", 2),
      issue("c", "web", "web-started", 1),
    ]);
    expect(names(entries)).toEqual(["Backlog", "Todo", "In Progress", "Done", "Canceled"]);
    const started = entries.find((e) => e.category === "started")!;
    expect(started.issues.map((i) => i.id)).toEqual(["a", "c"]);
    expect(entries.find((e) => e.category === "backlog")!.issues).toEqual([]);
  });

  it("merges states with the same name and category across projects", () => {
    const entries = legendOf([...statesOf("web"), ...statesOf("api")], [
      issue("w", "web", "web-completed"),
      issue("a", "api", "api-completed"),
    ]);
    expect(entries).toHaveLength(5);
    const done = entries.find((e) => e.name === "Done")!;
    expect(done.states.map((s) => s.projectId)).toEqual(["web", "api"]);
    expect(done.issues.map((i) => i.id)).toEqual(["w", "a"]);
  });

  it("two projects with the seven defaults group into seven states in workflow order", () => {
    const seven = (projectId: string): WorkflowState[] =>
      ["Backlog", "Todo", "In Progress", "Review", "Feedback", "Done", "Canceled"].map((name, position) => ({
        id: `${projectId}-${name}`,
        projectId,
        name,
        position,
        category: ({ Backlog: "backlog", Todo: "unstarted", Done: "completed", Canceled: "canceled" } as Record<string, WorkflowStateCategory>)[name] ?? "started",
      }));
    const entries = legendOf([...seven("web"), ...seven("api")], [issue("f", "api", "api-Feedback")]);
    expect(names(entries)).toEqual(["Backlog", "Todo", "In Progress", "Review", "Feedback", "Done", "Canceled"]);
    expect(entries.find((e) => e.name === "Feedback")!.issues.map((i) => i.id)).toEqual(["f"]);
    expect(entries.find((e) => e.name === "Review")!.states.map((s) => s.projectId)).toEqual(["web", "api"]);
  });

  it("keeps same-named states of different categories apart", () => {
    const review: WorkflowState = { id: "api-review", projectId: "api", name: "Done", category: "started", position: 9 };
    const entries = legendOf([...statesOf("api"), review], []);
    expect(entries.filter((e) => e.name === "Done").map((e) => e.category)).toEqual(["completed", "started"]);
  });

  it("puts an issue whose state is not in the store in an Unknown state group, last", () => {
    const entries = legendOf(statesOf("web"), [issue("x", "web", "missing")]);
    const last = entries.at(-1)!;
    expect(last.id).toBe(UNKNOWN_STATE);
    expect(last.name).toBe("Unknown state");
    expect(last.issues.map((i) => i.id)).toEqual(["x"]);
  });

  it("adds no Unknown state group when every issue has its state", () => {
    expect(legendOf(statesOf("web"), [issue("a", "web", "web-backlog")]).some((e) => e.id === UNKNOWN_STATE)).toBe(false);
  });
});

describe("byOrder", () => {
  it("sorts groups in work order and the strip in workflow order", () => {
    const entries = legendOf(statesOf("web"), []);
    expect(names([...entries].sort(byOrder(GROUP_ORDER)))).toEqual(["In Progress", "Todo", "Backlog", "Done", "Canceled"]);
    expect(names([...entries].sort(byOrder(WORKFLOW)))).toEqual(["Backlog", "Todo", "In Progress", "Done", "Canceled"]);
  });

  it("orders states of one category by position", () => {
    const review: WorkflowState = { id: "web-review", projectId: "web", name: "In Review", category: "started", position: 4 };
    const entries = legendOf([...statesOf("web"), review], []);
    expect(names([...entries].sort(byOrder(GROUP_ORDER))).slice(0, 2)).toEqual(["In Progress", "In Review"]);
  });
});

describe("newIssueTarget", () => {
  const done = () => legendOf([...statesOf("web"), ...statesOf("api")], []).find((e) => e.name === "Done")!;

  it("uses the open project's state", () => {
    expect(newIssueTarget(done(), "api", ["api", "web"])?.id).toBe("api-completed");
  });

  it("on All issues, uses the first active project that has the state", () => {
    expect(newIssueTarget(done(), undefined, ["api", "web"])?.id).toBe("api-completed");
    expect(newIssueTarget(done(), undefined, ["web", "api"])?.id).toBe("web-completed");
  });

  it("skips projects that are not active (archived)", () => {
    expect(newIssueTarget(done(), undefined, ["web"])?.id).toBe("web-completed");
    expect(newIssueTarget(done(), undefined, [])).toBeUndefined();
  });
});

describe("projectSwatch", () => {
  it("is stable for an id and never grey", () => {
    const ids = Array.from({ length: 200 }, (_, i) => `project-${i}`);
    for (const id of ids) {
      expect(projectSwatch({ id })).toBe(projectSwatch({ id, color: null }));
      expect(projectSwatch({ id })).not.toBe("grey");
      expect(LABEL_KEYS).toContain(projectSwatch({ id }));
    }
    // Spread over the keys rather than stuck on one.
    expect(new Set(ids.map((id) => projectSwatch({ id }))).size).toBeGreaterThan(5);
  });

  it("is the stored colour when the project has one", () => {
    expect(projectSwatch({ id: "project-1", color: "teal" })).toBe("teal");
  });
});
