import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // `@/` is `src/` (the alias shadcn/ui's generated components import through).
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
});
