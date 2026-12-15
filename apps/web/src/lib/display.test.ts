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
import { labelNameKey, type Label, type Member, type Priority, type WorkflowState } from "@filigree/domain";
import { compileToPredicate, createTokenCache, memberNameIndex, parseQuery, resolveQuery } from "@filigree/query";
import { describe, expect, it } from "vitest";
import type { IssueView } from "@/store/workspace-store";
import {
  DEFAULT_DISPLAY,
  EMPTY_QUERY,
  clearFilterClauses,
  displayKey,
  liveQuery,
  withoutFreeText,
  effectiveOrder,
  filterCount,
  filterForms,
  groupIssues,
  groupIssueSteps,
  hasClauseValue,
  isDefaultDisplay,
  ordersFor,
  parseDisplay,
  queryAst,
  stateClauseNames,
  toggleClauseValue,
  type DisplayContext,
  type IssueDisplay,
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
/** The issues `query` keeps, as the list's derivation compiles it (list-view.ts): resolved against `c`'s maps. */
function filterByQuery(list: readonly IssueView[], query: string, c: DisplayContext): IssueView[] {
  const parsed = parseQuery(query);
  if (!parsed.ok) throw new Error(parsed.error.message);
  const statesByName = new Map<string, string[]>();
  for (const s of c.states) statesByName.set(s.name.toLowerCase(), [...(statesByName.get(s.name.toLowerCase()) ?? []), s.id]);
  const resolved = resolveQuery(parsed.ast, {
    me: "jane",
    now: 1000,
    projectsByKey: new Map([["WEB", "web"]]),
    membersByName: memberNameIndex([...c.members.values()].map((m) => ({ id: m.userId, name: m.name }))),
    statesByName,
    labelsByName: new Map([...c.labels.values()].map((l) => [labelNameKey(l.name), l.id])),
  });
  const test = compileToPredicate(resolved, { tokensOf: createTokenCache().tokensOf });
  return list.filter((i) => test(i, c.labelIds.get(i.id)));
}
const ids = (over: Partial<IssueDisplay> = {}, query = EMPTY_QUERY, c = ctx()) =>
  groupIssues(filterByQuery(issues, query, c), display(over), c).flatMap((g) => g.issueIds);

describe("groupIssueSteps", () => {
  it("groups as groupIssues does, in steps of at most 1,000 issues per pass (Phase 3 polish)", () => {
    const many = Array.from({ length: 2500 }, (_, i) =>
      row(i + 1, { stateId: i % 3 === 0 ? "active" : "todo", priority: ((i % 5) as IssueView["priority"]), assigneeId: i % 2 === 0 ? "jane" : null }),
    );
    for (const groupBy of ["state", "priority", "assignee", "label", "none"] as const) {
      for (const list of [many, [...many].reverse()]) {
        const steps = groupIssueSteps(list, display({ groupBy }), ctx());
        let yields = 0;
        let step = steps.next();
        while (step.done !== true) {
          yields++;
          step = steps.next();
        }
        // At least one pass over the 2,500 issues, yielding every 1,000.
        expect(yields, groupBy).toBeGreaterThanOrEqual(2);
        expect(step.value, groupBy).toEqual(groupIssues([...list], display({ groupBy }), ctx()));
        expect(step.value.flatMap((g) => g.issueIds).length, groupBy).toBeGreaterThanOrEqual(2500);
      }
    }
  });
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
    const review = "state: Review";
    const reviewOnly = groupIssues(filterByQuery(issues, review, ctx()), display({ layout: "board" }), ctx({ onlyStates: stateClauseNames(queryAst(review)) }));
    expect(reviewOnly.map((g) => [g.groupId, g.issueIds])).toEqual([["started:Review", []]]);
    // The list leaves empty groups out.
    expect(groups().map((g) => g.label)).toEqual(["Active", "Todo"]);
  });

  it("quick filters combine with title, key, state, label, priority and assignee", () => {
    expect(ids({}, "  LAYout ")).toEqual(["2"]);
    // A key in free text finds its issue (Task 3.2), as the filter box's "title or key contains" did.
    expect(ids({}, "web-1 label: Bug priority: none state: Todo")).toEqual(["1"]);
    expect(ids({}, "assignee: Jane priority: urgent")).toEqual([]);
    expect(ids({}, "assignee: jane")).toEqual(["4", "1"]);
    // Values of one clause are alternatives.
    expect(ids({ groupBy: "none" }, "priority: urgent, high")).toEqual(["3", "2", "4"]);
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

describe("the filter model (one query string)", () => {
  it("the Filter menu writes query text: a value goes into its field's clause, and the clause goes with its last value", () => {
    const one = toggleClauseValue(EMPTY_QUERY, "state", filterForms.state("In Progress"));
    expect(one).toBe('state:"In Progress"');
    expect(hasClauseValue(queryAst(one), "state", filterForms.state("in progress"))).toBe(true);
    const two = toggleClauseValue(one, "state", filterForms.state("Todo"));
    expect(two).toBe('state:"In Progress", Todo');
    expect(toggleClauseValue(toggleClauseValue(two, "state", filterForms.state("in progress")), "state", filterForms.state("TODO"))).toBe(EMPTY_QUERY);
    // Other fields get their own clause; what the user typed stays, in canonical form.
    const typed = toggleClauseValue("login   -label:wontfix", "assignee", filterForms.assignee("Ana Lima", false));
    expect(typed).toBe('login -label:wontfix assignee:"Ana Lima"');
    expect(toggleClauseValue(typed, "label", filterForms.noLabel())).toBe('login -label:wontfix assignee:"Ana Lima" label:empty');
    expect(filterCount(queryAst(typed))).toBe(1);
    // The signed-in user is written as `me` and found under either form.
    const mine = toggleClauseValue(EMPTY_QUERY, "assignee", filterForms.assignee("Jane", true));
    expect(mine).toBe("assignee:me");
    expect(toggleClauseValue("assignee: Jane", "assignee", filterForms.assignee("Jane", true))).toBe(EMPTY_QUERY);
    // Priority 0 is `none`, and `priority: empty` counts as it.
    expect(toggleClauseValue(EMPTY_QUERY, "priority", filterForms.priority(0 as Priority))).toBe("priority:none");
    expect(hasClauseValue(queryAst("priority: empty"), "priority", filterForms.priority(0 as Priority))).toBe(true);
  });

  it("leaves a query that does not parse as it is, and clears only the menu's clauses", () => {
    expect(toggleClauseValue("state: (", "state", filterForms.state("Todo"))).toBe("state: (");
    expect(clearFilterClauses('crash state: Todo assignee: me -label: bug label: ui')).toBe("crash -label:bug");
    expect(clearFilterClauses("state: (")).toBe("state: (");
  });

  it("closing the narrow filter box drops only the typed text (I2)", () => {
    expect(withoutFreeText('login crash state:Todo "In Progress" assignee:me')).toBe("state:Todo assignee:me");
    expect(withoutFreeText("login")).toBe(EMPTY_QUERY);
    expect(withoutFreeText("state: Todo -label: bug")).toBe("state:Todo -label:bug");
    expect(withoutFreeText("state: (")).toBe(EMPTY_QUERY);
    // Half-typed: the clauses of the last query that parsed stay (fix round 2).
    expect(withoutFreeText("state:Todo label:", "state:Todo")).toBe("state:Todo");
    expect(withoutFreeText("login state:Todo label:", "login state:Todo")).toBe("state:Todo");
  });

  it("the word being typed matches as a prefix in the list only (user ruling 2026-12-15)", () => {
    expect(liveQuery("cach", 4)).toBe("cach*");
    expect(liveQuery("login cach", 10)).toBe("login cach*");
    // Only the word ending at the caret; nowhere else, never twice.
    expect(liveQuery("cach login", 4)).toBe("cach* login");
    expect(liveQuery("cach login", 2)).toBe("cach login");
    expect(liveQuery("cach ", 5)).toBe("cach ");
    expect(liveQuery("cach*", 5)).toBe("cach*");
    expect(liveQuery("cach", null)).toBe("cach");
    // Not a field's value or a quoted phrase.
    expect(liveQuery("state: Tod", 10)).toBe("state: Tod");
    expect(liveQuery('"cach', 5)).toBe('"cach');
    // A trailing `or` may be the start of `order` (fix round 2): a word with its `*`.
    expect(liveQuery("a or", 4)).toBe("a or*");
    // Typing a key finds every issue whose number starts with what is typed so far.
    expect(liveQuery("web-1", 5)).toBe("web-1*");
    // A word whose start lexes as a keyword (fix round 2): me, empty, a non-leading or/and with nothing after it.
    for (const word of ["meeting", "order", "android", "emptying"]) {
      for (let n = 1; n <= word.length; n++) {
        const q = `login ${word.slice(0, n)}`;
        expect(liveQuery(q, q.length), q).toBe(`${q}*`);
      }
    }
    expect(liveQuery("me", 2)).toBe("me*");
    expect(liveQuery("or", 2)).toBe("or*");
    expect(liveQuery("empty", 5)).toBe("empty*");
    // A finished field value is never prefixed; nor a keyword with a term after it.
    expect(liveQuery("assignee: me", 12)).toBe("assignee: me");
    expect(liveQuery("label: empty", 12)).toBe("label: empty");
    expect(liveQuery("a or b", 4)).toBe("a or b");
    // A keyword in a field's value position is not a free-text word being typed (Phase 3 polish).
    for (const q of ["label: or", "label: and", "label:or", "-label: and", "state: Todo label: or"]) expect(liveQuery(q, q.length), q).toBe(q);
    // Under the cap only: a query at QUERY_MAX_LENGTH stays exact.
    const full = "x".repeat(1000);
    expect(liveQuery(full, 1000)).toBe(full);
  });

  it("filters by no assignee and no label", () => {
    expect(ids({ groupBy: "none" }, "assignee: empty")).toEqual(["3"]);
    expect(ids({ groupBy: "none" }, "label: empty")).toEqual(["3", "2", "4"]);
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
