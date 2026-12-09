import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist", "**/node_modules", ".superpowers", "spikes", "**/.wrangler", "apps/worker/worker-configuration.d.ts"] },
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    // The domain package must stay runtime-agnostic: no Cloudflare imports.
    files: ["packages/domain/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["cloudflare:*", "@cloudflare/*"], message: "packages/domain must not depend on Cloudflare runtime modules." },
          ],
        },
      ],
    },
  },
);
