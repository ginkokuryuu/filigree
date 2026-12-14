// Task 3.7: AST → query string, the inverse of `parseQuery`. The search bar's Filter menu and legend strip edit a
// query's clauses as AST and write them back through this, so the query string stays the one filter model. For every
// AST the parser returns, `parseQuery(serialize(ast))` gives the same AST (serialize.test.ts runs the 3.1 random
// generator through it: a second oracle for the hand-written parser). The output is canonical, not the user's
// spelling: `State:Open` comes back as `state:Open`, extra spaces and commas go.

import { fieldOf, type QueryNode, type RelativeDate, type Value } from "./ast";

/** Characters that end a bare word (parse.ts's WORD_STOP). */
const WORD_STOP = /[\s(),"]/;

const isKeyword = (word: string): boolean => /^(or|and)$/i.test(word);

/** A term the parser would read back as the same free-text word without quotes. */
function bareText(word: string): boolean {
  if (word === "" || WORD_STOP.test(word) || word.startsWith("-") || isKeyword(word)) return false;
  // `state:x` would be a field; `foo:x` (an unknown name) stays a word.
  const colon = word.indexOf(":");
  return !(colon > 0 && fieldOf(word.slice(0, colon)) !== null);
}

/** A field value the parser would read back as the same text value without quotes (`me` and `empty` are keywords there). */
function bareValue(word: string): boolean {
  return word !== "" && !WORD_STOP.test(word) && !word.startsWith("-") && !isKeyword(word) && !/^(me|empty)$/i.test(word);
}

/** `"…"` with `\` and `"` escaped: `unescapeQuoted` gives `s` back. */
export function quote(s: string): string {
  return `"${s.replace(/[\\"]/g, "\\$&")}"`;
}

function relative(d: RelativeDate): string {
  const { amount, unit } = d.offset;
  // `now` parses as `{ amount: 0, unit: "d" }`; any other zero offset keeps its unit (`now-0h`).
  if (amount === 0 && unit === "d") return "now";
  return `now-${-amount}${unit}`;
}

/** One field value as written after the colon. */
export function serializeValue(v: Value): string {
  switch (v.kind) {
    case "me":
      return "me";
    case "empty":
      return "empty";
    case "date":
      return typeof v.value === "string" ? v.value : relative(v.value);
    case "text":
      return bareValue(v.value) ? v.value : quote(v.value);
  }
}

function field(node: Extract<QueryNode, { kind: "field" }>): string {
  const head = `${node.field}:`;
  switch (node.op) {
    case ">":
    case "<":
      return head + node.op + serializeValue(node.values[0]!);
    case "..":
      return `${head}${serializeValue(node.values[0]!)}..${serializeValue(node.values[1]!)}`;
    case ":":
      return head + node.values.map(serializeValue).join(", ");
  }
}

/** `node` as it may stand where `unary` is read: a group in parentheses unless it is one term or a field. */
function unary(node: QueryNode): string {
  if (node.kind === "and" || node.kind === "or" || (node.kind === "text" && node.terms.length !== 1)) return `(${serialize(node)})`;
  return serialize(node);
}

/** The query string for `ast`. The empty query (`and[]`) is "". */
export function serialize(ast: QueryNode): string {
  switch (ast.kind) {
    case "text":
      return ast.terms.map((t) => (bareText(t) ? t : quote(t))).join(" ");
    case "field":
      return field(ast);
    case "not":
      return `-${unary(ast.child)}`;
    case "and":
      // `or` binds looser and a nested `and` is its own group: both keep their parentheses.
      return ast.children.map((c) => (c.kind === "and" || c.kind === "or" ? `(${serialize(c)})` : serialize(c))).join(" ");
    case "or":
      return ast.children.map((c) => (c.kind === "or" ? `(${serialize(c)})` : serialize(c))).join(" or ");
  }
}
