// Task 3.3: compile a ResolvedQuery into a predicate over the local store. Task 3.4 compiles the same
// query to SQL + FTS5 and Task 3.5 checks that both return the same issues, so every rule here must be
// expressible in SQLite; the rules are written down in docs/query-language.md ("Matching").

import type { Issue } from "@filigree/domain";
import type { IssueKeyAlt, ResolvedQuery, ResolvedTerm } from "./resolve";
import { tokenize } from "./tokenize";

/** The fields the predicate reads. `number` is null for a pending create (the store's IssueView). */
export type QueryIssue = Pick<
  Issue,
  "id" | "projectId" | "stateId" | "assigneeId" | "creatorId" | "priority" | "createdAt" | "updatedAt" | "title"
  | "description" | "deletedAt" | "archivedAt"
> & { number: number | null };

/** An issue's FTS5 tokens per column, in order, and the set of both. */
export type IssueTokens = { title: readonly string[]; description: readonly string[]; all: ReadonlySet<string> };

export type CompileOptions = { tokensOf: (issue: QueryIssue) => IssueTokens; includeArchived?: boolean };

/** Labels come apart from the issue (the store keeps them in a map); undefined means no labels. */
export type IssuePredicate = (issue: QueryIssue, labelIds: ReadonlySet<string> | undefined) => boolean;

type Test = (issue: QueryIssue, labelIds: ReadonlySet<string> | undefined) => boolean;

/** A free-text term after tokenizing: a single token, or a phrase; `prefix` applies to the last token. */
export type CompiledTerm = { tokens: string[]; prefix: boolean; key: IssueKeyAlt | undefined };

const TRUE: Test = () => true;
const FALSE: Test = () => false;

/** `text*` is a prefix term; the `*` is not part of the text. A term with no tokens (`!!!`) is dropped. */
export function compileTerm(term: ResolvedTerm): CompiledTerm | null {
  const prefix = term.text.endsWith("*");
  const tokens = tokenize(prefix ? term.text.slice(0, -1) : term.text);
  if (tokens.length === 0 && !term.key) return null;
  return { tokens, prefix, key: term.key };
}

const SORTED = Symbol("sortedTokens");
/** IssueTokens as the token cache builds them: also carrying the distinct tokens in code-unit order. */
type IndexedTokens = IssueTokens & { readonly [SORTED]: readonly string[] };
const FOREIGN = new WeakMap<IssueTokens, readonly string[]>();

/**
 * IssueTokens for two token lists, with the sorted distinct tokens a prefix term binary-searches (a scan of
 * every token costs too much over 10,000 issues). The token cache builds every entry with this.
 */
export function indexTokens(title: readonly string[], description: readonly string[]): IssueTokens {
  const all = new Set(title);
  for (const t of description) all.add(t);
  const tokens: IndexedTokens = { title, description, all, [SORTED]: [...all].sort() };
  return tokens;
}

function sortedTokens(tokens: IssueTokens): readonly string[] {
  const own = (tokens as Partial<IndexedTokens>)[SORTED];
  if (own !== undefined) return own;
  // Tokens from another tokensOf: sorted on first use.
  let sorted = FOREIGN.get(tokens);
  if (sorted === undefined) {
    sorted = [...tokens.all].sort();
    FOREIGN.set(tokens, sorted);
  }
  return sorted;
}

/** Some token starts with `prefix` (FTS5 `"prefix" *`; the token itself counts). */
function hasPrefix(tokens: IssueTokens, prefix: string): boolean {
  // The tokens that start with `prefix` sort together, from the first token >= prefix.
  const sorted = sortedTokens(tokens);
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < prefix) lo = mid + 1;
    else hi = mid;
  }
  return lo < sorted.length && sorted[lo]!.startsWith(prefix);
}

/** A phrase of two or more tokens, adjacent and in order within one column; with `prefix`, the last token is a prefix. */
function phraseIn(column: readonly string[], phrase: readonly string[], prefix: boolean): boolean {
  const n = phrase.length;
  const last = n - 1;
  const first = phrase[0]!;
  for (let i = 0; i + n <= column.length; i++) {
    if (column[i] !== first) continue;
    let k = 1;
    for (; k < n; k++) {
      const t = column[i + k]!;
      if (k === last && prefix ? !t.startsWith(phrase[k]!) : t !== phrase[k]) break;
    }
    if (k === n) return true;
  }
  return false;
}

function matchText(term: CompiledTerm, tokens: IssueTokens): boolean {
  const { tokens: phrase, prefix } = term;
  const n = phrase.length;
  if (n === 0) return false;
  if (n === 1) return prefix ? hasPrefix(tokens, phrase[0]!) : tokens.all.has(phrase[0]!);
  // Cheap rejection first: every whole token must occur somewhere.
  const exact = prefix ? n - 1 : n;
  for (let k = 0; k < exact; k++) if (!tokens.all.has(phrase[k]!)) return false;
  if (prefix && !hasPrefix(tokens, phrase[n - 1]!)) return false;
  return phraseIn(tokens.title, phrase, prefix) || phraseIn(tokens.description, phrase, prefix);
}

/** The issue the key names; with `prefix`, its project's issues whose number's digits start with `digits`. */
function matchKey(key: IssueKeyAlt, issue: QueryIssue): boolean {
  if (issue.number === null || issue.projectId !== key.projectId) return false;
  const digits = String(issue.number);
  return key.prefix ? digits.startsWith(key.digits) : digits === key.digits;
}

/** Field tests first, free text last: the result is the same, and most issues fail before tokens are needed. */
const cost = (q: ResolvedQuery): number => (q.kind === "text" ? 2 : q.kind === "and" || q.kind === "or" || q.kind === "not" ? 1 : 0);

function compile(q: ResolvedQuery, tokensOf: CompileOptions["tokensOf"]): Test {
  switch (q.kind) {
    case "and":
    case "or": {
      const parts = [...q.children].sort((a, b) => cost(a) - cost(b)).map((c) => compile(c, tokensOf));
      if (parts.length === 0) return q.kind === "and" ? TRUE : FALSE;
      if (parts.length === 1) return parts[0]!;
      return q.kind === "and"
        ? (i, l) => {
            for (const p of parts) if (!p(i, l)) return false;
            return true;
          }
        : (i, l) => {
            for (const p of parts) if (p(i, l)) return true;
            return false;
          };
    }
    case "not": {
      const child = compile(q.child, tokensOf);
      return (i, l) => !child(i, l);
    }
    case "project": {
      const ids = new Set(q.ids);
      return ids.size === 0 ? FALSE : (i) => ids.has(i.projectId);
    }
    case "state": {
      const ids = new Set(q.ids);
      return ids.size === 0 ? FALSE : (i) => ids.has(i.stateId);
    }
    case "reporter": {
      const ids = new Set(q.ids);
      return ids.size === 0 ? FALSE : (i) => ids.has(i.creatorId);
    }
    case "assignee": {
      const ids = new Set(q.ids);
      const none = q.none;
      return (i) => (i.assigneeId === null ? none : ids.has(i.assigneeId));
    }
    case "label": {
      const ids = [...new Set(q.ids)];
      const none = q.none;
      return (_i, labels) => {
        if (labels === undefined || labels.size === 0) return none;
        for (const id of ids) if (labels.has(id)) return true;
        return false;
      };
    }
    case "priority": {
      const values = new Set(q.values);
      return values.size === 0 ? FALSE : (i) => values.has(i.priority);
    }
    case "date": {
      const ranges = q.ranges;
      if (ranges.length === 0) return FALSE;
      const at = q.field === "created" ? (i: QueryIssue) => i.createdAt : (i: QueryIssue) => i.updatedAt;
      return (i) => {
        const t = at(i);
        for (const r of ranges) if (t >= r.from && t < r.to) return true;
        return false;
      };
    }
    case "text": {
      const terms = q.terms.map(compileTerm).filter((t): t is CompiledTerm => t !== null);
      if (terms.length === 0) return TRUE;
      return (i) => {
        let tokens: IssueTokens | undefined;
        for (const term of terms) {
          if (term.key && matchKey(term.key, i)) continue;
          tokens ??= tokensOf(i);
          if (!matchText(term, tokens)) return false;
        }
        return true;
      };
    }
  }
}

/**
 * The predicate for a resolved query. A deleted issue never matches; an archived one only with
 * `includeArchived`. Both checks sit outside the query, so `-x` never brings them back.
 */
export function compileToPredicate(q: ResolvedQuery, opts: CompileOptions): IssuePredicate {
  const test = compile(q, opts.tokensOf);
  const includeArchived = opts.includeArchived ?? false;
  return (issue, labelIds) => {
    if (issue.deletedAt !== null) return false;
    if (issue.archivedAt !== null && !includeArchived) return false;
    return test(issue, labelIds);
  };
}
