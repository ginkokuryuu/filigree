// Fresh process: time module evaluation (import of the bundle) and the first parses.
import { pathToFileURL } from "node:url";
import { SPEC_EXAMPLE } from "../src/cases.ts";

const url = pathToFileURL(process.argv[2]!).href;
const t0 = performance.now();
const mod = (await import(url)) as { parseQuery?: (s: string) => unknown };
const t1 = performance.now();
let first = 0;
let second = 0;
if (mod.parseQuery) {
  mod.parseQuery(SPEC_EXAMPLE);
  const t2 = performance.now();
  mod.parseQuery(SPEC_EXAMPLE);
  const t3 = performance.now();
  first = t2 - t1;
  second = t3 - t2;
}
console.log(JSON.stringify({ importMs: t1 - t0, firstParseMs: first, secondParseMs: second }));
