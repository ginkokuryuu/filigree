// Build step for the Peggy prototype (and the Lezer highlighter grammar): grammar → JS module.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const bin = (name: string) => `${root}node_modules/${name}`;
execFileSync(process.execPath, [bin("peggy/bin/peggy.js"), "--format", "es", "-o", "src/peggy/grammar.js", "src/peggy/grammar.peggy"], { cwd: root, stdio: "inherit" });
console.log("built src/peggy/grammar.js");
execFileSync(process.execPath, [bin("@lezer/generator/src/lezer-generator.cjs"), "src/lezer/query.grammar", "-o", "src/lezer/parser.js"], { cwd: root, stdio: "inherit" });
console.log("built src/lezer/parser.js");
