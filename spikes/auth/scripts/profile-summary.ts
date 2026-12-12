// Attributes the self time of a V8 .cpuprofile (from scripts/profile.ts under --cpu-prof) to packages and to the
// top functions. Usage: node scripts/profile-summary.ts <file.cpuprofile> [top]
import { readFileSync } from "node:fs";

type Node = { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; hitCount?: number };
const prof = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as { nodes: Node[]; startTime: number; endTime: number; samples: number[] };
const top = Number(process.argv[3] ?? "20");
const total = prof.nodes.reduce((a, n) => a + (n.hitCount ?? 0), 0);
const pkgOf = (url: string) => {
  if (!url) return "(native / V8: GC, compile, builtins)";
  const m = url.match(/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/);
  if (m) return m[1]!;
  if (url.startsWith("node:")) return "node: builtins";
  return url.includes("/spikes/auth/") ? "spike code" : url;
};
const byPkg = new Map<string, number>();
const byFn = new Map<string, number>();
for (const n of prof.nodes) {
  const h = n.hitCount ?? 0;
  if (!h) continue;
  const pkg = n.callFrame.functionName === "(garbage collector)" ? "(garbage collector)" : n.callFrame.functionName === "(program)" ? "(program)" : n.callFrame.functionName === "(idle)" ? "(idle)" : pkgOf(n.callFrame.url);
  byPkg.set(pkg, (byPkg.get(pkg) ?? 0) + h);
  const fn = `${n.callFrame.functionName || "(anonymous)"} ${pkg}`;
  byFn.set(fn, (byFn.get(fn) ?? 0) + h);
}
const pc = (h: number) => `${((100 * h) / total).toFixed(1)} %`;
console.log(`samples: ${total}, duration ${((prof.endTime - prof.startTime) / 1000).toFixed(0)} ms`);
console.log("\nself time by package:");
for (const [k, v] of [...byPkg].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`  ${pc(v).padStart(7)}  ${k}`);
console.log(`\ntop ${top} functions (self):`);
for (const [k, v] of [...byFn].sort((a, b) => b[1] - a[1]).slice(0, top)) console.log(`  ${pc(v).padStart(7)}  ${k}`);
