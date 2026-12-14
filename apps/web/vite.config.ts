import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** `node_modules` packages whose path matches one of these names. */
const packages = (...names: string[]) => new RegExp(`[\\/]node_modules[\\/](${names.join("|")})[\\/]`);

/**
 * The build id sent with client error reports (src/perf/report-errors.ts): `FILIGREE_RELEASE` when set, else
 * the commit being built, else "dev" (a build outside a git checkout).
 */
function release(): string {
  if (process.env.FILIGREE_RELEASE) return process.env.FILIGREE_RELEASE;
  try {
    return execFileSync("git", ["rev-parse", "--short=12", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "dev";
  }
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: { __FILIGREE_RELEASE__: JSON.stringify(release()) },
  // `@/` is `src/` (the alias shadcn/ui's generated components import through).
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  build: {
    rolldownOptions: {
      output: {
        // Vendor chunks (rolldown's form of `manualChunks`, which it deprecates). Every chunk loads
        // up front (no lazy routes), so this only splits the bytes for caching: a release that
        // changes app code leaves the vendor chunks cached. Each stays under Vite's 500 kB warning.
        codeSplitting: {
          groups: [
            { name: "react", test: packages("react", "react-dom", "scheduler") },
            { name: "router", test: packages("@tanstack") },
            { name: "ui", test: packages("radix-ui", "@radix-ui", "@floating-ui", "sonner", "lucide-react", "cn", "class-variance-authority", "@dnd-kit") },
            { name: "data", test: packages("zod", "mobx", "mobx-react-lite", "idb") },
            // The query bar's editor (Task 3.7): CodeMirror 6 and Lezer, about 100 KB gzip on their own.
            { name: "editor", test: packages("@codemirror", "@lezer", "style-mod", "w3c-keyname", "crelt", "@marijn") },
            // The query language (parser, resolver, client compiler and its tokenizer tables, the Lezer grammar).
            { name: "query", test: /[\\/]packages[\\/]query[\\/]src[\\/]/ },
          ],
        },
      },
    },
  },
});
