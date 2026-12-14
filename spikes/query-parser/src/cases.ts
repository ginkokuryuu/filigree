// The Task 3.1 test cases shared by the tests, the Lezer check and the benchmarks.
import type { QueryNode, Value } from "./ast.ts";

const t = (value: string): Value => ({ kind: "text", value });
const field = (f: string, values: Value[], op = ":"): QueryNode => ({ kind: "field", field: f, op, values }) as QueryNode;
const not = (child: QueryNode): QueryNode => ({ kind: "not", child });
const text = (...terms: string[]): QueryNode => ({ kind: "text", terms });
const and = (...children: QueryNode[]): QueryNode => ({ kind: "and", children });
const or = (...children: QueryNode[]): QueryNode => ({ kind: "or", children });
const rel = (amount: number, unit: string): Value => ({ kind: "date", value: { base: "now", offset: { amount, unit } } }) as Value;
const iso = (value: string): Value => ({ kind: "date", value });

export const SPEC_EXAMPLE = 'project: WEB assignee: me state: Open, "In Progress" label: -wontfix updated: >now-7d login bug';

export const OK: [string, string, QueryNode][] = [
  ["spec example", SPEC_EXAMPLE, and(
    field("project", [t("WEB")]),
    field("assignee", [{ kind: "me" }]),
    field("state", [t("Open"), t("In Progress")]),
    not(field("label", [t("wontfix")])),
    field("updated", [rel(-7, "d")], ">"),
    text("login", "bug"),
  )],
  ["-assignee: me is not", "-assignee: me", not(field("assignee", [{ kind: "me" }]))],
  ["a or b", "a or b", or(text("a"), text("b"))],
  ["or binds looser than and", "a b OR c", or(text("a", "b"), text("c"))],
  ["parentheses", "(state: Open or state: Done) bug", and(or(field("state", [t("Open")]), field("state", [t("Done")])), text("bug"))],
  ["negated group", "-(a b)", not(text("a", "b"))],
  ["date range", "updated: 2026-01-01..2026-02-01", field("updated", [iso("2026-01-01"), iso("2026-02-01")], "..")],
  ["relative range", "created: now-14d..now", field("created", [rel(-14, "d"), rel(0, "d")], "..")],
  ["assignee: empty", "assignee: empty", field("assignee", [{ kind: "empty" }])],
  ['unknown field "foo:" is free text', "foo: bar", text("foo:", "bar")],
  ["unknown field without space", "foo:bar baz", text("foo:bar", "baz")],
  ["empty string", "", and()],
  ["whitespace only", "   ", and()],
  ["quoted free text is one term", '"login bug" crash*', text("login bug", "crash*")],
  ["quoted me is text", 'assignee: "me"', field("assignee", [t("me")])],
  ["field without space, case-insensitive", "State:Open,Done", field("state", [t("Open"), t("Done")])],
  ["explicit and", "a and b", text("a", "b")],
  ["word that starts with or", "order oracle", text("order", "oracle")],
  ["escaped quote", 'state: "say \\"hi\\""', field("state", [t('say "hi"')])],
  ["negated free text", "bug -flaky", and(text("bug"), not(text("flaky")))],
  ["date list", "created: 2026-01-01, 2026-01-02", field("created", [iso("2026-01-01"), iso("2026-01-02")])],
  ["hours", "updated: <now-12h", field("updated", [rel(-12, "h")], "<")],
  ["stray commas are separators", "a, b", text("a", "b")],
];

export const ERR: [string, string, number][] = [
  ["reports unbalanced parenthesis with offset", "(a or b", 7],
  ["stray )", "a b)", 3],
  ["unterminated quote", 'login "bug', 6],
  ["state: with no value", "state:", 6],
  ["updated: > with no date", "updated: >", 9],
  ["date field with a non-date", "updated: yesterday", 9],
  ["trailing or", "a or", 4],
  ["leading or", "or a", 0],
  ["trailing comma in a value list", "state: Open,", 12],
  ["dangling -", "bug -", 5],
  ["range in a list", "updated: now, now-7d..now", 14],
];

// About 300 characters, every construct at least once.
export const LONG_QUERY =
  '(project: WEB or project: API) assignee: me, alice, "Bob Smith" state: Open, "In Progress", Review ' +
  '-label: wontfix, duplicate priority: high, urgent updated: >now-14d created: 2026-01-01..2026-06-30 ' +
  'reporter: -empty "login page" crash* timeout or (label: regression state: -Done) safari mobile -flaky';
