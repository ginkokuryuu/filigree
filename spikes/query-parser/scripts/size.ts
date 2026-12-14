// Size: esbuild bundle (minified ESM, runtime deps included) and gzip of each parser → dist/, results/size.md
import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync, brotliCompressSync } from "node:zlib";

const root = new URL("..", import.meta.url);
const ENTRIES: Record<string, string> = {
  hand: "src/hand/parse.ts",
  peggy: "src/peggy/parse.ts",
  chevrotain: "src/chevrotain/parse.ts",
  "chevrotain-skipvalidations": "src/chevrotain/parse-skipvalidations.ts",
  "ast-only (baseline)": "src/entries/ast-only.ts",
  "lezer highlighter (3.7)": "src/entries/lezer.ts",
  "lezer-tables (3.7, @lezer/* external: CodeMirror's @codemirror/language already depends on them)": "src/entries/lezer.ts",
};
const rows = ["| Bundle | Minified bytes | Gzip bytes | Brotli bytes | eval / new Function |", "|---|---|---|---|---|"];
const out: Record<string, { min: number; gzip: number; brotli: number }> = {};
for (const [name, entry] of Object.entries(ENTRIES)) {
  const file = `dist/${name.split(" ")[0]}.js`;
  await build({
    entryPoints: [new URL(entry, root).pathname.replace(/^\/([A-Z]:)/, "$1")],
    bundle: true, minify: true, format: "esm", target: "es2022", platform: "neutral",
    external: name.startsWith("lezer-tables") ? ["@lezer/*"] : [],
    outfile: new URL(file, root).pathname.replace(/^\/([A-Z]:)/, "$1"), logLevel: "warning",
  });
  const buf = readFileSync(new URL(file, root));
  const text = buf.toString("utf8");
  const dynamic = /\beval\(|new Function\(|\bFunction\(/.test(text) ? "**found**" : "none";
  out[name] = { min: buf.length, gzip: gzipSync(buf, { level: 9 }).length, brotli: brotliCompressSync(buf).length };
  rows.push(`| ${name} | ${out[name].min.toLocaleString("en")} | ${out[name].gzip.toLocaleString("en")} | ${out[name].brotli.toLocaleString("en")} | ${dynamic} |`);
}
const md = "# Bundle size (esbuild 0.28.2, --bundle --minify, ESM, es2022)\n\n" + rows.join("\n") + "\n";
writeFileSync(new URL("results/size.md", root), md);
writeFileSync(new URL("results/size.json", root), JSON.stringify(out, null, 2));
console.log(md);
