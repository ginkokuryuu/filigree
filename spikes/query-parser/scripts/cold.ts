// Cold start: N fresh processes per bundle; median module-evaluation and first-parse time.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const N = 25;
const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const max = (xs: number[]) => Math.max(...xs);
const rows = ["| Bundle | import (module eval) p50 ms | max ms | first parse p50 ms | max ms | second parse p50 ms |", "|---|---|---|---|---|---|"];
const raw: Record<string, unknown[]> = {};
for (const name of ["ast-only", "hand", "peggy", "chevrotain", "chevrotain-skipvalidations"]) {
  const rs: { importMs: number; firstParseMs: number; secondParseMs: number }[] = [];
  for (let i = 0; i < N; i++) {
    rs.push(JSON.parse(execFileSync(process.execPath, ["scripts/cold-child.ts", `dist/${name}.js`], { cwd: root }).toString()));
  }
  raw[name] = rs;
  const imp = rs.map((r) => r.importMs), fp = rs.map((r) => r.firstParseMs), sp = rs.map((r) => r.secondParseMs);
  rows.push(`| ${name} | ${med(imp).toFixed(2)} | ${max(imp).toFixed(2)} | ${med(fp).toFixed(3)} | ${max(fp).toFixed(3)} | ${med(sp).toFixed(3)} |`);
}
const md = `# Cold start (Node ${process.version}, ${N} fresh processes per bundle; import includes reading the file)\n\n${rows.join("\n")}\n`;
writeFileSync(new URL("../results/cold.md", import.meta.url), md);
writeFileSync(new URL("../results/cold.json", import.meta.url), JSON.stringify(raw, null, 2));
console.log(md);
