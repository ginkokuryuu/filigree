import "fake-indexeddb/auto";
import type { WorkflowState, WorkflowStateCategory } from "@filigree/domain";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { openPersistence } from "@/store/persist";
import { WorkspaceStore } from "@/store/workspace-store";
import { StatusIcon } from "./status-icon";

const DEFAULTS: [string, WorkflowStateCategory][] = [
  ["Backlog", "backlog"],
  ["Todo", "unstarted"],
  ["In Progress", "started"],
  ["Review", "started"],
  ["Feedback", "started"],
  ["Done", "completed"],
  ["Canceled", "canceled"],
];

const defaultsOf = (projectId: string): WorkflowState[] =>
  DEFAULTS.map(([name, category], position) => ({ id: `${projectId}-${name}`, projectId, name, category, position }));

async function storeWith(states: WorkflowState[]): Promise<WorkspaceStore> {
  const persistence = await openPersistence({ userId: "u1", workspaceId: `w-${Math.random()}` });
  const store = new WorkspaceStore(persistence, { userId: "u1" });
  await store.load();
  store.loadSnapshotPage({
    object: "w1",
    syncId: 1,
    nextCursor: null,
    entities: [
      { entity: "project", rows: [...new Set(states.map((s) => s.projectId))].map((id) => ({ id, key: id.toUpperCase(), name: id, visibility: "workspace", createdAt: 1, archivedAt: null, color: null })) },
      { entity: "workflow_state", rows: states.map((s) => ({ ...s })) },
    ],
  });
  return store;
}

const wedge = (html: string) => /<path d="([^"]+)" fill="currentColor"/.exec(html)?.[1];

describe("the in-progress symbols", () => {
  it("one started state is half filled", async () => {
    const store = await storeWith([
      { id: "a", projectId: "p", name: "Todo", category: "unstarted", position: 0 },
      { id: "b", projectId: "p", name: "Doing", category: "started", position: 1 },
    ]);
    expect(store.stateLook("b")).toEqual({ category: "started", fill: 0.5, tone: "default" });
  });

  it("three started states fill a quarter, a half and three quarters", async () => {
    const store = await storeWith(defaultsOf("p"));
    expect(store.stateLook("p-In Progress")?.fill).toBe(0.25);
    expect(store.stateLook("p-Review")?.fill).toBe(0.5);
    expect(store.stateLook("p-Feedback")).toEqual({ category: "started", fill: 0.75, tone: "feedback" });
    expect(store.stateLook("p-Review")?.tone).toBe("default");
    expect(store.stateLook("p-Done")?.category).toBe("completed");
  });

  it("a seeded project with duplicate started names looks like a real one", async () => {
    const states = [
      ...defaultsOf("p"),
      { id: "p-dup-ip", projectId: "p", name: "in progress", category: "started" as const, position: 2 },
      { id: "p-dup-rev", projectId: "p", name: "Review", category: "started" as const, position: 3 },
    ];
    const store = await storeWith(states);
    expect(store.stateLook("p-In Progress")?.fill).toBe(0.25);
    expect(store.stateLook("p-dup-ip")?.fill).toBe(0.25);
    expect(store.stateLook("p-Review")?.fill).toBe(0.5);
    expect(store.stateLook("p-dup-rev")?.fill).toBe(0.5);
    expect(store.stateLook("p-Feedback")?.fill).toBe(0.75);
  });

  it("projects are counted on their own", async () => {
    const store = await storeWith([...defaultsOf("p"), { id: "q-x", projectId: "q", name: "Doing", category: "started", position: 0 }]);
    expect(store.stateLook("q-x")?.fill).toBe(0.5);
    expect(store.stateLook("p-In Progress")?.fill).toBe(0.25);
  });

  it("the wedge follows fill", () => {
    const quarter = wedge(renderToStaticMarkup(<StatusIcon category="started" fill={0.25} />));
    const threeQuarters = wedge(renderToStaticMarkup(<StatusIcon category="started" fill={0.75} />));
    expect(quarter).toBeDefined();
    expect(threeQuarters).toBeDefined();
    expect(quarter).not.toBe(threeQuarters);
    expect(wedge(renderToStaticMarkup(<StatusIcon category="backlog" fill={0.25} />))).toBeUndefined();
  });

  it("tone feedback draws in contour", () => {
    expect(renderToStaticMarkup(<StatusIcon category="started" tone="feedback" />)).toContain("text-contour");
    expect(renderToStaticMarkup(<StatusIcon category="started" />)).toContain("text-status-started");
  });
});
