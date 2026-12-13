import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** `node_modules` packages whose path matches one of these names. */
const packages = (...names: string[]) => new RegExp(`[\\/]node_modules[\\/](${names.join("|")})[\\/]`);

export default defineConfig({
  plugins: [react(), tailwindcss()],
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
            { name: "ui", test: packages("radix-ui", "@radix-ui", "@floating-ui", "sonner", "lucide-react", "cn", "class-variance-authority") },
            { name: "data", test: packages("zod", "mobx", "mobx-react-lite", "idb") },
          ],
        },
      },
    },
  },
});
