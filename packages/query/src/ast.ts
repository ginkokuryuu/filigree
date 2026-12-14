// The query AST (Task 3.1) and the small helpers parse.ts builds it with.

export type Field = "project" | "assignee" | "state" | "label" | "priority" | "created" | "updated" | "reporter";
export type RelativeDate = { base: "now"; offset: { amount: number; unit: "h" | "d" | "w" | "m" } };
export type Value =
  | { kind: "text"; value: string }
  | { kind: "me" }
  | { kind: "empty" }
  | { kind: "date"; value: RelativeDate | string };
export type QueryNode =
  | { kind: "and" | "or"; children: QueryNode[] }
  | { kind: "not"; child: QueryNode }
  | { kind: "field"; field: Field; op: ":" | ">" | "<" | ".."; values: Value[] }
  | { kind: "text"; terms: string[] };
export type ParseError = { message: string; offset: number };
export type ParseResult = { ok: true; ast: QueryNode } | { ok: false; error: ParseError };

export const FIELDS: readonly Field[] = ["project", "assignee", "state", "label", "priority", "created", "updated", "reporter"];
export const DATE_FIELDS: ReadonlySet<Field> = new Set<Field>(["created", "updated"]);

/** Thrown inside the parser to report a positioned error; caught in parseQuery. */
export class QueryError extends Error {
  offset: number;
  constructor(message: string, offset: number) {
    super(message);
    this.offset = offset;
  }
}

// One date item: `2026-01-31`, `now`, `now-7d`.
const DATE = String.raw`(\d{4}-\d{2}-\d{2}|now(?:-\d{1,6}[hdwm])?)`; // at most 6 digits in an offset
const DATE_ITEM = new RegExp(String.raw`^(?:([<>])${DATE}|${DATE}\.\.${DATE}|${DATE})$`, "i");

export function dateValue(s: string): Value {
  const lower = s.toLowerCase();
  if (lower === "now") return { kind: "date", value: { base: "now", offset: { amount: 0, unit: "d" } } };
  if (lower.startsWith("now-")) {
    const unit = lower[lower.length - 1] as "h" | "d" | "w" | "m";
    return { kind: "date", value: { base: "now", offset: { amount: -Number(lower.slice(4, -1)) || 0, unit } } };
  }
  return { kind: "date", value: s };
}

/**
 * A date field's value word, lexed as one unit: `>now-7d`, `<2026-01-01`,
 * `2026-01-01..2026-02-01`, `now-7d`. Returns null if it is not a date item.
 */
export function parseDateItem(word: string): { op: ":" | ">" | "<" | ".."; values: Value[] } | null {
  const m = DATE_ITEM.exec(word);
  if (!m) return null;
  if (![m[2], m[3], m[4], m[5]].every((d) => d === undefined || validDate(d))) return null;
  if (m[1]) return { op: m[1] as ">" | "<", values: [dateValue(m[2]!)] };
  if (m[3]) return { op: "..", values: [dateValue(m[3]), dateValue(m[4]!)] };
  return { op: ":", values: [dateValue(m[5]!)] };
}

export function fieldOf(name: string): Field | null {
  const lower = name.toLowerCase() as Field;
  return FIELDS.includes(lower) ? lower : null;
}

export function textValue(word: string, quoted: boolean): Value {
  if (!quoted) {
    const lower = word.toLowerCase();
    if (lower === "me") return { kind: "me" };
    if (lower === "empty") return { kind: "empty" };
  }
  return { kind: "text", value: word };
}

/** Build a field node from its value items; `negated` wraps it in `not`. */
export function mkField(
  field: Field,
  items: { word: string; quoted: boolean; offset: number }[],
  negated: boolean,
): QueryNode {
  let node: QueryNode;
  if (DATE_FIELDS.has(field)) {
    const parsed = items.map((it) => {
      const d = it.quoted ? null : parseDateItem(it.word);
      if (!d) throw new QueryError(`"${it.word}" is not a date (use 2026-01-31, now or now-7d)`, it.offset);
      return { d, offset: it.offset };
    });
    if (parsed.length === 1) node = { kind: "field", field, op: parsed[0]!.d.op, values: parsed[0]!.d.values };
    else {
      const bad = parsed.find((p) => p.d.op !== ":");
      if (bad) throw new QueryError(`a ${bad.d.op} date cannot be part of a list`, bad.offset);
      node = { kind: "field", field, op: ":", values: parsed.flatMap((p) => p.d.values) };
    }
  } else {
    node = { kind: "field", field, op: ":", values: items.map((it) => textValue(it.word, it.quoted)) };
  }
  return negated ? { kind: "not", child: node } : node;
}

/** Adjacent free-text nodes merge; a group of one collapses to its child. */
export function mkAnd(children: QueryNode[]): QueryNode {
  const out: QueryNode[] = [];
  for (const c of children) {
    const prev = out[out.length - 1];
    if (c.kind === "text" && prev?.kind === "text") out[out.length - 1] = { kind: "text", terms: [...prev.terms, ...c.terms] };
    else out.push(c);
  }
  return out.length === 1 ? out[0]! : { kind: "and", children: out };
}

export function mkOr(children: QueryNode[]): QueryNode {
  return children.length === 1 ? children[0]! : { kind: "or", children };
}

/** Top level: the empty query is `and[]`. */
export function mkRoot(node: QueryNode | null): QueryNode {
  return node ?? { kind: "and", children: [] };
}

export function unescapeQuoted(inner: string): string {
  return inner.replace(/\\(.)/g, "$1");
}

/** `now`/`now-7d` are always valid; an ISO date must be a real calendar day (month 1-12, day in the month, leap years). */
export function validDate(s: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return true;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1]!;
  return d <= days;
}
