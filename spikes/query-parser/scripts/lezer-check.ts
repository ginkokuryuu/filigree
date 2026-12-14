// Lezer fit (Task 3.7): do the 3.1 cases parse without error nodes, and do the
// highlighter's FieldColon nodes sit where the real parser found fields?
import { writeFileSync } from "node:fs";
import { LONG_QUERY, OK } from "../src/cases.ts";
import { parseQuery } from "../src/hand/parse.ts";
import type { QueryNode } from "../src/ast.ts";
// @ts-ignore generated file
import { parser } from "../src/lezer/parser.js";

function fieldCount(n: QueryNode): number {
  if (n.kind === "field") return 1;
  if (n.kind === "not") return fieldCount(n.child);
  if (n.kind === "and" || n.kind === "or") return n.children.reduce((s, c) => s + fieldCount(c), 0);
  return 0;
}

const lines: string[] = [];
let errorFree = 0;
let fieldMismatch = 0;
const inputs = [...OK.map(([label, input]) => [label, input] as const), ["~300-char query", LONG_QUERY] as const];
for (const [label, input] of inputs) {
  const tree = parser.parse(input);
  let errors = 0;
  let fields = 0;
  tree.iterate({ enter: (n: { type: { isError: boolean; name: string } }) => {
    if (n.type.isError) errors++;
    if (n.type.name === "Field") fields++;
  } });
  const r = parseQuery(input);
  const expected = r.ok ? fieldCount(r.ast) : -1;
  if (errors === 0) errorFree++;
  if (fields !== expected) fieldMismatch++;
  lines.push(`${errors === 0 ? "ok " : "ERR"} fields lezer=${fields} parser=${expected}${fields !== expected ? "  <-- differs" : ""}  ${label}: ${JSON.stringify(input)}`);
}
lines.unshift(`${errorFree}/${inputs.length} inputs without Lezer error nodes; ${fieldMismatch} with a different field count`, "");
lines.push("", "Spec example tree:", parser.parse(OK[0]![1]).toString());
writeFileSync(new URL("../results/lezer.txt", import.meta.url), lines.join("\n") + "\n");
console.log(lines.join("\n"));
