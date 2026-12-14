// Error quality: message + offset from each prototype for malformed inputs → results/errors.md
import { writeFileSync } from "node:fs";
import { parseQuery as hand } from "../src/hand/parse.ts";
import { parseQuery as peggy } from "../src/peggy/parse.ts";
import { parseQuery as chevrotain } from "../src/chevrotain/parse.ts";

const INPUTS = ['login "bug', "state:", "updated: >", "a b)", "(a or b", "a or", "bug -", "state: Open,", "updated: yesterday", "or a"];
const rows = ["| Input | Parser | Offset | Message |", "|---|---|---|---|"];
for (const q of INPUTS) {
  for (const [name, p] of Object.entries({ hand, peggy, chevrotain })) {
    const r = p(q);
    const msg = r.ok ? "(parsed)" : r.error.message.replace(/\n\s*/g, " ").replace(/\|/g, "\|");
    rows.push(`| \`${q}\` | ${name} | ${r.ok ? "-" : r.error.offset} | ${msg} |`);
  }
}
const out = "# Error messages (Peggy: wrapper maps `expected`; Chevrotain: default messages)\n\n" + rows.join("\n") + "\n";
writeFileSync(new URL("../results/errors.md", import.meta.url), out);
console.log(out);
