// The grammar's keywords, matched case-insensitively as parse.ts does: a whole word `or`, `and`, `me` or `empty` in
// any case is that keyword (`@external specialize` in query.grammar), any other word stays a `Word`.
import type { Stack } from "@lezer/lr";
import { AndKw, Empty, Me, OrKw } from "./parser.terms";

const KEYWORDS = new Map<string, number>([
  ["or", OrKw],
  ["and", AndKw],
  ["me", Me],
  ["empty", Empty],
]);

/** The keyword term `value` is, or -1 for an ordinary word. The parser passes its stack too; a keyword needs none. */
export const keyword: (value: string, stack: Stack) => number = (value) =>
  value.length <= 5 ? (KEYWORDS.get(value.toLowerCase()) ?? -1) : -1;
