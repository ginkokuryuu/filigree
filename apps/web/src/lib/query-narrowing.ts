// Incremental filtering while typing (Task 3.7 fix round 1, user ruling 2026-12-15 "optimise"): when the new query
// can only keep a subset of what the previous one kept, the list filters the previous result instead of every
// issue. Typing a word appends to the word being typed (a prefix term, `liveQuery`) or adds a term to the top-level
// AND; both narrow. Anything this does not recognise (a changed field, `or`, `not`, a deleted character) is "does
// not narrow", and the list filters from the start: the answer is the same either way, only slower.
import { compileTerm, type CompiledTerm, type ResolvedQuery, type ResolvedTerm } from "@filigree/query";

/** The top level's conjuncts: an `and`'s children, or the query itself. */
const conjuncts = (q: ResolvedQuery): ResolvedQuery[] => (q.kind === "and" ? q.children : [q]);

/** Every issue `next` keeps, `prev` keeps too: the term `next` is at least as strict as `prev`. */
function termNarrows(prev: CompiledTerm, next: CompiledTerm): boolean {
  // A key alternative adds issues by key alone: only a longer prefix of the same key keeps to the old ones.
  if (next.key !== undefined) {
    const old = prev.key;
    if (old === undefined || old.projectId !== next.key.projectId || !old.prefix || !next.key.digits.startsWith(old.digits)) return false;
  }
  const a = prev.tokens;
  const b = next.tokens;
  // A key-only term (`WEB-1*` that tokenizes to nothing more): only a narrower key-only term keeps to it.
  if (a.length === 0) return b.length === 0;
  if (b.length < a.length) return false;
  for (let i = 0; i < a.length - 1; i++) if (a[i] !== b[i]) return false;
  const last = a.length - 1;
  if (prev.prefix) return b[last]!.startsWith(a[last]!);
  // An exact term stays the same term.
  return b.length === a.length && b[last] === a[last] && !next.prefix;
}

/** The text terms of the top level, compiled (a term that tokenizes to nothing is dropped, as the predicate does). */
function textTerms(q: ResolvedQuery[]): CompiledTerm[] {
  const out: CompiledTerm[] = [];
  for (const c of q) {
    if (c.kind !== "text") continue;
    for (const t of c.terms as ResolvedTerm[]) {
      const compiled = compileTerm(t);
      if (compiled !== null) out.push(compiled);
    }
  }
  return out;
}

const same = (a: ResolvedQuery, b: ResolvedQuery): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Whether every issue `next` matches, `prev` matches too. True when each of `prev`'s top-level conjuncts is in `next`
 * unchanged, and each of its free-text terms has a term in `next` at least as strict (an extended prefix, the same
 * word); `next` may add conjuncts and terms.
 */
export function narrows(prev: ResolvedQuery, next: ResolvedQuery): boolean {
  const before = conjuncts(prev);
  const after = conjuncts(next);
  if (prev.kind === "or" || next.kind === "or") return same(prev, next);
  for (const c of before) {
    if (c.kind === "text") continue;
    if (!after.some((n) => same(n, c))) return false;
  }
  const newTerms = textTerms(after);
  return textTerms(before).every((t) => newTerms.some((n) => termNarrows(t, n)));
}
