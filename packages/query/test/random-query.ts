// A seeded random-query generator: each string is 1-10 pieces of the query language, glued together with no
// separator beyond the pieces' own spaces (or with `sep` between them), so it hits both valid and broken input.
// Deterministic for a seed and separator.
// Task 3.7 reuses it for the serializer round trip.

export const PIECES: readonly string[] = [
  "project:", "State:", "updated:", "created:", "foo:", " ", " ", " ", ",", ", ", "(", ")", "-", "or", "OR", "and",
  "me", "empty", '"In Progress"', '"x', "WEB", "bug", "login*", ">now-7d", "<2026-01-01", "now-14d..now",
  "2026-01-01..2026-02-01", ">", "order", "a-b", "x:y",
];

/**
 * Pieces that compile to per-row subqueries (Task 3.6's cost rules): `label:` clauses with value lists, `empty` and
 * negation, and issue-key terms (exact and prefix) alone and under `not`/`or`. Not in the default set (the parser
 * and parity tests depend on its exact output); pass `[...PIECES, ...COST_PIECES]` as `pieces`.
 */
export const COST_PIECES: readonly string[] = [
  "label: bug", "label: bug, wontfix", "label: empty", "label: bug, empty", "label: -wontfix", "-label: bug, empty",
  "label: -bug, empty", "-label: wontfix", "WEB-12", "web-1*", "API-3", "-WEB-12", "-API-3*", "(WEB-12 or crash)",
  "-(cache API-3)", "(label: bug or web-1*)", "NOPE-4", "crash",
];

/** mulberry32: a small, fast seeded PRNG returning floats in [0, 1). */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * `sep` goes between pieces: "" (the default) glues them into long words, " " gives mostly well-formed queries.
 * `pieces` defaults to PIECES; the default output for a seed never changes.
 */
export function randomQueries(seed: number, n: number, sep = "", pieces: readonly string[] = PIECES): string[] {
  const rnd = prng(seed);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const len = 1 + Math.floor(rnd() * 10);
    let q = "";
    for (let j = 0; j < len; j++) q += (j > 0 ? sep : "") + pieces[Math.floor(rnd() * pieces.length)]!;
    out.push(q);
  }
  return out;
}
