// One parser per process (no JIT cross-talk). Times each parse with hrtime.
import { pathToFileURL } from "node:url";
import { LONG_QUERY, SPEC_EXAMPLE } from "../src/cases.ts";

const [bundle, runsArg] = process.argv.slice(2);
const { parseQuery } = (await import(pathToFileURL(bundle!).href)) as { parseQuery: (s: string) => { ok: boolean } };
const RUNS = Number(runsArg ?? 100_000);

function stats(samplesNs: Float64Array) {
  const s = Array.from(samplesNs).sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]! / 1000;
  return { n: s.length, p50: at(0.5), p99: at(0.99), p999: at(0.999), max: s[s.length - 1]! / 1000 };
}
function timeEach(inputs: string[], runs: number) {
  const out = new Float64Array(runs);
  let sink = 0;
  for (let i = 0; i < runs; i++) {
    const q = inputs[i % inputs.length]!;
    const t0 = process.hrtime.bigint();
    const r = parseQuery(q);
    out[i] = Number(process.hrtime.bigint() - t0);
    if (r.ok) sink++;
  }
  return { ...stats(out), okShare: sink / runs };
}
const prefixes = Array.from({ length: LONG_QUERY.length }, (_, i) => LONG_QUERY.slice(0, i + 1));
// warm-up
timeEach([SPEC_EXAMPLE, LONG_QUERY, ...prefixes], 20_000);
const result = {
  spec: timeEach([SPEC_EXAMPLE], RUNS),
  long: timeEach([LONG_QUERY], RUNS),
  keystrokes: timeEach(prefixes, RUNS), // every prefix of the long query: typing it, many mid-typing errors
};
console.log(JSON.stringify(result));
