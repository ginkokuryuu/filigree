// Task 3.2: resolve names and dates in a parsed query, once, so the client predicate (3.3) and the
// SQL compiler (3.4) only compare IDs and epoch milliseconds. Every time-zone and range decision is
// made here. The rules are written down in docs/query-language.md ("Resolution").

import { labelNameKey } from "@filigree/domain";
import { validDate, type QueryNode, type RelativeDate, type Value } from "./ast";

export type ResolveContext = {
  me: string;
  /** Epoch ms. */
  now: number;
  projectsByKey: Map<string, string>;
  membersByName: Map<string, string[]>;
  statesByName: Map<string, string[]>;
  labelsByName: Map<string, string>;
};

/** Half-open `[from, to)` in epoch ms. Open ends use EPOCH_MIN / EPOCH_MAX, so every bound is a finite number. */
export type DateRange = { from: number; to: number };
/** The limits of a JS Date. */
export const EPOCH_MIN = -8.64e15;
export const EPOCH_MAX = 8.64e15;

export type IssueKeyAlt = { projectId: string; digits: string; prefix: boolean };
export type ResolvedTerm = { text: string; key?: IssueKeyAlt };

/**
 * `ids`/`values`/`ranges` are unions; an empty list matches nothing (an unknown or ambiguous name
 * resolves to no ID, which is the same as an impossible ID). `not` still negates the result.
 */
export type ResolvedQuery =
  | { kind: "and" | "or"; children: ResolvedQuery[] }
  | { kind: "not"; child: ResolvedQuery }
  | { kind: "project"; ids: string[] }
  | { kind: "state"; ids: string[] }
  /** `none`: also matches an issue with no assignee. */
  | { kind: "assignee"; ids: string[]; none: boolean }
  | { kind: "reporter"; ids: string[] }
  /** Matches an issue carrying any of `ids`; with `none`, also an issue with no labels. */
  | { kind: "label"; ids: string[]; none: boolean }
  /** Priority numbers 0..4 (domain scale). */
  | { kind: "priority"; values: number[] }
  /** The field's timestamp (epoch ms) falls in any of `ranges`. */
  | { kind: "date"; field: "created" | "updated"; ranges: DateRange[] }
  /** Terms are AND'd. A term with `key` also matches the issue whose key it names. */
  | { kind: "text"; terms: ResolvedTerm[] };

const PRIORITY_BY_NAME: Record<string, number> = { none: 0, urgent: 1, high: 2, medium: 3, low: 4 };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const nameKey = (s: string): string => s.trim().normalize("NFC").toLowerCase();

/**
 * Index members by full display name and by first word (NFC, lowercased). A full name wins over a first word: members
 * "Sam" and "Sam Lee" give `sam` to Sam alone (final review C-I3). A first word counts only where no full name is that
 * key. More than one ID under a key means ambiguous: two "Sam"s, or "Sam Lee" and "Sam Park" under `sam`.
 */
export function memberNameIndex(members: ReadonlyArray<{ id: string; name: string }>): Map<string, string[]> {
  const full = new Map<string, string[]>();
  const first = new Map<string, string[]>();
  const add = (index: Map<string, string[]>, key: string, id: string) => {
    if (!key) return;
    const ids = index.get(key);
    if (!ids) index.set(key, [id]);
    else if (!ids.includes(id)) ids.push(id);
  };
  for (const m of members) {
    const name = nameKey(m.name);
    add(full, name, m.id);
    add(first, name.split(/\s+/)[0] ?? "", m.id);
  }
  for (const [key, ids] of first) if (!full.has(key)) full.set(key, ids);
  return full;
}

function daysIn(y: number, m0: number): number {
  const d = new Date(0);
  d.setUTCFullYear(y, m0 + 1, 0);
  return d.getUTCDate();
}

/** Start of a UTC day, or null for anything that is not a valid ISO calendar date. */
function dayStart(iso: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m || !validDate(iso)) return null;
  const d = new Date(0);
  d.setUTCFullYear(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime();
}

function relativeInstant(now: number, rel: RelativeDate): number | null {
  const { amount, unit } = rel.offset;
  let t: number;
  if (unit === "h") t = now + amount * HOUR;
  else if (unit === "d") t = now + amount * DAY;
  else if (unit === "w") t = now + amount * 7 * DAY;
  else {
    const d = new Date(now);
    const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + amount;
    const y = Math.floor(total / 12);
    const m0 = total - y * 12;
    const out = new Date(now);
    out.setUTCFullYear(y, m0, Math.min(d.getUTCDate(), daysIn(y, m0)));
    t = out.getTime();
  }
  return Number.isFinite(t) && t >= EPOCH_MIN && t <= EPOCH_MAX ? t : null;
}

type Endpoint = { t: number; wholeDay: boolean };
function endpoint(v: Value | undefined, now: number): Endpoint | null {
  if (!v || v.kind !== "date") return null;
  if (typeof v.value === "string") {
    const t = dayStart(v.value);
    return t === null ? null : { t, wholeDay: true };
  }
  const t = relativeInstant(now, v.value);
  return t === null ? null : { t, wholeDay: false };
}

const clampRange = (from: number, to: number): DateRange[] => {
  const f = Math.max(from, EPOCH_MIN);
  const t = Math.min(to, EPOCH_MAX);
  return f < t ? [{ from: f, to: t }] : [];
};

function resolveDates(op: ":" | ">" | "<" | "..", values: Value[], now: number): DateRange[] {
  if (op === ":") {
    // Each item is a UTC day; a relative item is the UTC day that contains the instant.
    return values.flatMap((v) => {
      const e = endpoint(v, now);
      if (!e) return [];
      const start = e.wholeDay ? e.t : Math.floor(e.t / DAY) * DAY;
      return clampRange(start, start + DAY);
    });
  }
  const a = endpoint(values[0], now);
  if (!a) return [];
  if (op === ">") return clampRange(a.wholeDay ? a.t + DAY : a.t + 1, EPOCH_MAX);
  if (op === "<") return clampRange(EPOCH_MIN, a.t);
  const b = endpoint(values[1], now);
  if (!b) return [];
  return clampRange(a.t, b.wholeDay ? b.t + DAY : b.t + 1);
}

const unique = <T>(xs: T[]): T[] => [...new Set(xs)];
const textOf = (v: Value): string | null => (v.kind === "text" ? v.value : null);

function resolveField(node: Extract<QueryNode, { kind: "field" }>, ctx: ResolveContext, projectIds: Map<string, string>): ResolvedQuery {
  const { field, values } = node;
  const hasEmpty = values.some((v) => v.kind === "empty");
  switch (field) {
    case "created":
    case "updated":
      return { kind: "date", field, ranges: resolveDates(node.op, values, ctx.now) };
    case "project":
      return { kind: "project", ids: unique(values.flatMap((v) => {
        const t = textOf(v);
        const id = t === null ? undefined : projectIds.get(t.trim().toLowerCase());
        return id ? [id] : [];
      })) };
    case "state":
      return { kind: "state", ids: unique(values.flatMap((v) => {
        const t = textOf(v);
        return t === null ? [] : (ctx.statesByName.get(t.trim().toLowerCase()) ?? []);
      })) };
    case "label":
      return { kind: "label", none: hasEmpty, ids: unique(values.flatMap((v) => {
        const t = textOf(v);
        const id = t === null ? undefined : ctx.labelsByName.get(labelNameKey(t));
        return id ? [id] : [];
      })) };
    case "priority":
      return { kind: "priority", values: unique(values.flatMap((v) => {
        if (v.kind === "empty") return [0];
        const t = textOf(v);
        const p = t === null ? undefined : PRIORITY_BY_NAME[t.trim().toLowerCase()];
        return p === undefined ? [] : [p];
      })) };
    case "assignee":
    case "reporter": {
      const ids = unique(values.flatMap((v) => {
        if (v.kind === "me") return [ctx.me];
        const t = textOf(v);
        const found = t === null ? undefined : ctx.membersByName.get(nameKey(t));
        return found && found.length === 1 ? found : [];
      }));
      return field === "assignee" ? { kind: "assignee", ids, none: hasEmpty } : { kind: "reporter", ids };
    }
  }
}

/** A free-text term naming an issue key: `WEB-12`, `web-1*`. */
export const KEY_TERM = /^([A-Za-z][A-Za-z0-9]*)-(\d+)(\*)?$/;

function resolveTerm(text: string, projectIds: Map<string, string>): ResolvedTerm {
  const m = KEY_TERM.exec(text);
  const projectId = m ? projectIds.get(m[1]!.toLowerCase()) : undefined;
  if (!m || !projectId) return { text };
  return { text, key: { projectId, digits: m[2]!, prefix: m[3] === "*" } };
}

export function resolveQuery(ast: QueryNode, ctx: ResolveContext): ResolvedQuery {
  const projectIds = new Map<string, string>();
  for (const [key, id] of ctx.projectsByKey) projectIds.set(key.toLowerCase(), id);
  const go = (n: QueryNode): ResolvedQuery => {
    switch (n.kind) {
      case "and":
      case "or":
        return { kind: n.kind, children: n.children.map(go) };
      case "not":
        return { kind: "not", child: go(n.child) };
      case "field":
        return resolveField(n, ctx, projectIds);
      case "text":
        return { kind: "text", terms: n.terms.map((t) => resolveTerm(t, projectIds)) };
    }
  };
  return go(ast);
}
