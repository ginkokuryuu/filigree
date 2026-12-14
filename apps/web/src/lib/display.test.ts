// The grouping, filter and sort cases of "team views" are adapted from bolt-issues
// (apps/web/test/views.test.ts, https://github.com/peculiarnewbie/bolt-issues), used under its MIT licence:
//
//   MIT License
//
//   Copyright (c) 2026 the bolt-issues authors
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to deal
//   in the Software without restriction, including without limitation the rights
//   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all
//   copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//   SOFTWARE.
//
// Only the cases are ported (rewritten for Filigree's data and rules); no bolt-issues code is.
import type { Label, Member, Priority, WorkflowState } from "@filigree/domain";
import { describe, expect, it } from "vitest";
import type { IssueView } from "@/store/workspace-store";
import {
  DEFAULT_DISPLAY,
  EMPTY_FILTER,
  displayKey,
  effectiveOrder,
  filterIssues,
  groupIssues,
  hasFilterValue,
  isDefaultDisplay,
  ordersFor,
  parseDisplay,
  parseFilter,
  toggleFilterValue,
  type DisplayContext,
  type IssueDisplay,
  type IssueFilter,
} from "./display";

const states: WorkflowState[] = [
  { id: "todo", projectId: "web", name: "Todo", category: "unstarted", position: 0 },
  { id: "active", projectId: "web", name: "Active", category: "started", position: 1 },
  { id: "review", projectId: "web", name: "Review", category: "started", position: 2 },
  { id: "done", projectId: "web", name: "Done", category: "completed", position: 3 },
];

function row(number: number, over: Partial<IssueView> = {}): IssueView {
  return {
    id: String(number),
    projectId: "web",
    number,
    key: `WEB-${number}`,
    pending: false,
    title: "Draft",
    description: "",
    stateId: "todo",
    assigneeId: null,
    creatorId: "jane",
    createdAt: number,
    updatedAt: 100,
    priority: 0,
    sortOrder: null,
    deletedAt: null,
    deletedBy: null,
    archivedAt: null,
    ...over,
  };
}

const member = (userId: string, name: string): Member => ({ userId, name, role: "member", image: null, joinedAt: 0 });
const label = (id: string, name: string): Label => ({ id, name, color: "red", archivedAt: null });

const issues: IssueView[] = [
  row(1, { assigneeId: "jane" }),
  row(2, { priority: 1, assigneeId: "alex", title: "Fix layout" }),
  row(3, { priority: 1 }),
  row(4, { stateId: "active", priority: 2, assigneeId: "jane" }),
];

const ctx = (over: Partial<DisplayContext> = {}): DisplayContext => ({
  states,
  members: new Map([
    ["jane", member("jane", "Jane")],
    ["alex", member("alex", "Alex")],
  ]),
  labels: new Map([
    ["bug", label("bug", "Bug")],
    ["docs", label("docs", "Docs")],
  ]),
  labelIds: new Map([["1", new Set(["bug"])]]),
  ...over,
});

const display = (over: Partial<IssueDisplay> = {}): IssueDisplay => ({ ...DEFAULT_DISPLAY, ...over });
const groups = (over: Partial<IssueDisplay> = {}, list = issues, c = ctx()) => groupIssues(list, display(over), c);
const ids = (over: Partial<IssueDisplay> = {}, filter: IssueFilter = EMPTY_FILTER, c = ctx()) =>
  groupIssues(filterIssues(issues, filter, c), display(over), c).flatMap((g) => g.issueIds);
const clause = (field: "state" | "assignee" | "priority" | "label", ...values: string[]): IssueFilter => ({
  text: "",
  clauses: [{ field, values }],
});

describe("groupIssues (bolt-issues team views)", () => {
  it("priority ties favor newer keys and unprioritized work comes last", () => {
    // Work in hand first (started, then unstarted), then priority within a group.
    expect(ids()).toEqual(["4", "3", "2", "1"]);
    expect(ids({ groupBy: "none" })).toEqual(["3", "2", "4", "1"]);
    expect(groups({ groupBy: "priority" }).map((g) => g.label)).toEqual(["Urgent", "High", "No priority"]);
    expect(issues.map((i) => i.id)).toEqual(["1", "2", "3", "4"]); // the input is not sorted in place
  });

  it("boards keep empty state columns; a state filter keeps only its columns", () => {
    expect(groups({ layout: "board" }).map((g) => g.groupId)).toEqual(["unstarted:Todo", "started:Active", "started:Review", "completed:Done"]);
    // The board always groups by state, whatever the list's grouping.
    expect(groups({ layout: "board", groupBy: "assignee" }).map((g) => g.label)).toEqual(["Todo", "Active", "Review", "Done"]);
    const reviewFilter = clause("state", "started:Review");
    const reviewOnly = groupIssues(filterIssues(issues, reviewFilter, ctx()), display({ layout: "board" }), ctx({ filter: reviewFilter }));
    expect(reviewOnly.map((g) => [g.groupId, g.issueIds])).toEqual([["started:Review", []]]);
    // The list leaves empty groups out.
    expect(groups().map((g) => g.label)).toEqual(["Active", "Todo"]);
  });

  it("quick filters combine with title, key, state, label, priority and assignee", () => {
    expect(ids({}, { text: "  LAYout ", clauses: [] })).toEqual(["2"]);
    expect(
      ids({}, {
        text: "web-1",
        clauses: [
          { field: "label", values: ["bug"] },
          { field: "priority", values: ["0"] },
          { field: "state", values: ["unstarted:Todo"] },
        ],
      }),
    ).toEqual(["1"]);
    expect(ids({}, { text: "", clauses: [{ field: "assignee", values: ["jane"] }, { field: "priority", values: ["1"] }] })).toEqual([]);
    expect(ids({}, clause("assignee", "jane"))).toEqual(["4", "1"]);
    // Values of one clause are alternatives.
    expect(ids({ groupBy: "none" }, clause("priority", "1", "2"))).toEqual(["3", "2", "4"]);
    expect(ids({ groupBy: "none", orderBy: "created" })).toEqual(["4", "3", "2", "1"]);
  });

  it("malformed saved settings fall back to the defaults, field by field", () => {
    expect(parseDisplay(undefined)).toEqual(DEFAULT_DISPLAY);
    expect(parseDisplay(null)).toEqual(DEFAULT_DISPLAY);
    expect(parseDisplay("board")).toEqual(DEFAULT_DISPLAY);
    expect(parseDisplay({ layout: "timeline", groupBy: "label", orderBy: 4, properties: ["key", "bogus", "key", "updated"] })).toEqual({
      ...DEFAULT_DISPLAY,
      groupBy: "label",
      properties: ["key", "updated"],
    });
    expect(parseDisplay({ ...DEFAULT_DISPLAY, properties: "key" })).toEqual(DEFAULT_DISPLAY);
    const board = display({ layout: "board", orderBy: "manual", properties: [] });
    expect(parseDisplay(JSON.parse(JSON.stringify(board)))).toEqual(board);
  });
});

describe("groupIssues", () => {
  it("grouping returns ids", () => {
    for (const g of [...groups(), ...groups({ groupBy: "label" }), ...groups({ layout: "board" })]) {
      for (const id of g.issueIds) expect(typeof id).toBe("string");
    }
    expect(groups()[0]).toEqual({ groupId: "started:Active", label: "Active", issueIds: ["4"], category: "started", stateId: "active" });
  });

  it("group by assignee puts unassigned last", () => {
    expect(groups({ groupBy: "assignee" }).map((g) => [g.label, g.issueIds])).toEqual([
      ["Alex", ["2"]],
      ["Jane", ["4", "1"]],
      ["No assignee", ["3"]],
    ]);
    // An assignee who left the workspace is still a group, named by the id until the member is known.
    const gone = groups({ groupBy: "assignee" }, [row(9, { assigneeId: "ghost" })]);
    expect(gone.map((g) => g.label)).toEqual(["Unknown member"]);
  });

  it("group by label puts an issue with two labels in both groups", () => {
    const labelIds = new Map([
      ["1", new Set(["bug", "docs"])],
      ["2", new Set(["docs"])],
    ]);
    expect(groups({ groupBy: "label" }, issues, ctx({ labelIds })).map((g) => [g.label, g.issueIds])).toEqual([
      ["Bug", ["1"]],
      ["Docs", ["2", "1"]],
      ["No label", ["3", "4"]],
    ]);
  });

  it("orders by updated, newest first, then by number", () => {
    const list = [row(1, { updatedAt: 5 }), row(2, { updatedAt: 9 }), row(3, { updatedAt: 9 })];
    expect(groups({ groupBy: "none", orderBy: "updated" }, list).flatMap((g) => g.issueIds)).toEqual(["3", "2", "1"]);
  });

  it("manual order on the board: placed issues by sortOrder, then the rest by number; a pending create last", () => {
    const list = [row(1), row(2, { sortOrder: 5 }), row(3, { sortOrder: -1 }), row(4), { ...row(5), number: null, key: null }];
    expect(groups({ layout: "board", orderBy: "manual" }, list).flatMap((g) => g.issueIds)).toEqual(["3", "2", "1", "4", "5"]);
  });

  it("the list never orders by hand (layout §2): a saved manual order shows by priority there", () => {
    const list = [row(1, { sortOrder: 1, priority: 4 }), row(2, { sortOrder: 2, priority: 1 })];
    expect(groups({ groupBy: "none", orderBy: "manual" }, list).flatMap((g) => g.issueIds)).toEqual(["2", "1"]);
    expect(ordersFor("list")).toEqual(["priority", "updated", "created"]);
    expect(ordersFor("board")).toEqual(["priority", "updated", "created", "manual"]);
    expect(effectiveOrder(display({ orderBy: "manual" }))).toBe("priority");
    expect(effectiveOrder(display({ layout: "board", orderBy: "manual" }))).toBe("manual");
  });

  it("an issue whose state is not loaded yet still shows, in an Unknown state group", () => {
    const list = [row(1, { stateId: "missing" })];
    expect(groups({}, list).map((g) => [g.label, g.issueIds])).toEqual([["Unknown state", ["1"]]]);
  });
});

describe("the filter model", () => {
  it("toggling a value adds it to its clause, and removes the clause with its last value", () => {
    const one = toggleFilterValue(EMPTY_FILTER, "state", "started:Active");
    expect(one.clauses).toEqual([{ field: "state", values: ["started:Active"] }]);
    expect(hasFilterValue(one, "state", "started:Active")).toBe(true);
    const two = toggleFilterValue(one, "state", "unstarted:Todo");
    expect(two.clauses).toEqual([{ field: "state", values: ["started:Active", "unstarted:Todo"] }]);
    expect(toggleFilterValue(toggleFilterValue(two, "state", "started:Active"), "state", "unstarted:Todo")).toEqual(EMPTY_FILTER);
  });

  it("filters by no assignee and no label", () => {
    expect(ids({ groupBy: "none" }, clause("assignee", "none"))).toEqual(["3"]);
    expect(ids({ groupBy: "none" }, clause("label", "none"))).toEqual(["3", "2", "4"]);
  });

  it("parses clauses from a URL and drops what it does not know", () => {
    expect(parseFilter([{ field: "state", values: ["started:Active"] }, { field: "colour", values: ["x"] }, { field: "label", values: [] }, 5])).toEqual([
      { field: "state", values: ["started:Active"] },
    ]);
    expect(parseFilter("state")).toEqual([]);
  });
});

describe("display settings", () => {
  it("are keyed by page", () => {
    expect(displayKey("acme", "issues", "WEB")).toBe("/w/acme/issues?project=WEB");
    expect(displayKey("acme", "issues")).toBe("/w/acme/issues");
    expect(displayKey("acme", "my-issues")).toBe("/w/acme/my-issues");
  });

  it("know when they differ from the default (the Display button's dot)", () => {
    expect(isDefaultDisplay(DEFAULT_DISPLAY)).toBe(true);
    expect(isDefaultDisplay({ ...DEFAULT_DISPLAY, properties: [...DEFAULT_DISPLAY.properties].reverse() })).toBe(true);
    expect(isDefaultDisplay({ ...DEFAULT_DISPLAY, layout: "board" })).toBe(false);
    expect(isDefaultDisplay({ ...DEFAULT_DISPLAY, properties: ["key"] })).toBe(false);
  });
});

describe("priority groups", () => {
  it("run Urgent, High, Medium, Low, then No priority", () => {
    const list = ([0, 4, 3, 2, 1] as Priority[]).map((priority, i) => row(i + 1, { priority }));
    expect(groups({ groupBy: "priority" }, list).map((g) => g.label)).toEqual(["Urgent", "High", "Medium", "Low", "No priority"]);
  });
});
