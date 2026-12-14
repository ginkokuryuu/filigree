// Source files hold no raw control or format character (NUL, C0/C1, bidi overrides and the like): such a character
// makes git treat the file as binary and hide its diffs (fix-wave re-review, 2026-12-14). Write them as \u escapes.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const DIRS = ["packages", "apps/web/src", "apps/web/e2e", "apps/worker/src", "apps/worker/test", "scripts", "tools"];

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sources(path);
    else if (/\.(ts|tsx)$/.test(entry.name)) yield path;
  }
}

describe("source text", () => {
  it("no source file holds a raw control or format character", () => {
    const found: string[] = [];
    for (const dir of DIRS) {
      for (const path of sources(join(root, dir))) {
        const text = readFileSync(path, "utf8");
        const bad = [...text].filter((c) => c !== "\n" && c !== "\r" && c !== "\t" && /[\p{Cc}\p{Cf}]/u.test(c));
        if (bad.length > 0) found.push(`${path.slice(root.length)}: ${bad.map((c) => "U+" + c.codePointAt(0)!.toString(16).padStart(4, "0")).join(" ")}`);
      }
    }
    expect(found).toEqual([]);
  });
});
