// Differential check: random queries built from the language's pieces; do the
// three prototypes agree (same AST, or an error at the same offset)?
import { writeFileSync } from "node:fs";
import type { ParseResult } from "../src/ast.ts";
import { parseQuery as hand } from "../src/hand/parse.ts";
import { parseQuery as peggy } from "../src/peggy/parse.ts";
import { parseQuery as chevrotain } from "../src/chevrotain/parse.ts";

const PIECES = ["project:", "State:", "updated:", "created:", "foo:", " ", " ", " ", ",", ", ", "(", ")", "-", "or", "OR", "and",
  "me", "empty", '"In Progress"', '"x', "WEB", "bug", "login*", ">now-7d", "<2026-01-01", "now-14d..now", "2026-01-01..2026-02-01",
  ">", "order", "a-b", "x:y"];
let seed = 7;
const rnd = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);

const shape = (r: ParseResult) => (r.ok ? JSON.stringify(r.ast) : "error");
const key = (r: ParseResult) => (r.ok ? JSON.stringify(r.ast) : `error@${r.error.offset}`);
const show = (q: string, rs: Record<string, ParseResult>) =>
  `${JSON.stringify(q)}\n${Object.entries(rs).map(([n, r]) => `  ${n.padEnd(10)} ${key(r)}`).join("\n")}`;

const N = 20_000;
let okCount = 0;
let offsetOnly = 0;
const handVsPeggy: string[] = [];
const chevVsHand: string[] = [];
for (let i = 0; i < N; i++) {
  let q = "";
  const len = 1 + rnd(10);
  for (let j = 0; j < len; j++) q += PIECES[rnd(PIECES.length)];
  const rs = { hand: hand(q), peggy: peggy(q), chevrotain: chevrotain(q) };
  if (rs.hand.ok) okCount++;
  if (shape(rs.hand) !== shape(rs.peggy)) handVsPeggy.push(show(q, rs));
  if (shape(rs.hand) !== shape(rs.chevrotain)) chevVsHand.push(show(q, rs));
  if (shape(rs.hand) === shape(rs.peggy) && shape(rs.hand) === shape(rs.chevrotain)
    && (key(rs.hand) !== key(rs.peggy) || key(rs.hand) !== key(rs.chevrotain))) offsetOnly++;
}
const out = [
  `random queries: ${N}; parsed ok (hand): ${okCount}`,
  `hand vs peggy: different AST or ok/error on ${handVsPeggy.length}`,
  `chevrotain vs hand: different AST or ok/error on ${chevVsHand.length}`,
  `same outcome everywhere but a different error offset: ${offsetOnly}`,
  "", "## hand vs peggy (first 20)", ...handVsPeggy.slice(0, 20),
  "", "## chevrotain vs hand (first 20)", ...chevVsHand.slice(0, 20), "",
].join("\n");
writeFileSync(new URL("../results/agree.txt", import.meta.url), out);
console.log(out.split("\n").slice(0, 4).join("\n"));
