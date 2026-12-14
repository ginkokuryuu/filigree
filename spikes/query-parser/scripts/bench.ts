// Speed: median / p99 parse time (µs) per prototype, as bundled (dist/*.js). Run `pnpm size` first.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const ROUNDS = 3;
const all: Record<string, unknown[]> = {};
const rows = ["| Parser | Input | p50 µs | p99 µs | p99.9 µs | max µs |", "|---|---|---|---|---|---|"];
for (const name of ["hand", "peggy", "chevrotain"]) {
  all[name] = [];
  for (let r = 0; r < ROUNDS; r++) {
    const out = execFileSync(process.execPath, ["scripts/bench-child.ts", `dist/${name}.js`, "100000"], { cwd: root }).toString();
    all[name].push(JSON.parse(out));
  }
  for (const input of ["spec", "long", "keystrokes"] as const) {
    // report the median round by p99
    const rs = (all[name] as Record<string, { p50: number; p99: number; p999: number; max: number }>[]).map((x) => x[input]!).sort((a, b) => a.p99 - b.p99);
    const m = rs[1]!;
    const label = { spec: "spec example (95 chars)", long: "~300-char query", keystrokes: "each prefix of the 300-char query" }[input];
    rows.push(`| ${name} | ${label} | ${m.p50.toFixed(1)} | ${m.p99.toFixed(1)} | ${m.p999.toFixed(1)} | ${m.max.toFixed(0)} |`);
  }
}
const md = `# Parse time (Node ${process.version}, ${ROUNDS} processes × 100,000 timed parses per input after 20,000 warm-up; median round shown)\n\n${rows.join("\n")}\n`;
writeFileSync(new URL("../results/bench.md", import.meta.url), md);
writeFileSync(new URL("../results/bench.json", import.meta.url), JSON.stringify(all, null, 2));
console.log(md);
