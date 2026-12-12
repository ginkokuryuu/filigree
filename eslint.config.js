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
  {
    // Decision 0004 rule 3: only cross-project.ts (and worker tests) get Durable Object stubs.
    ignores: ["apps/worker/src/workspace/cross-project.ts", "apps/worker/test/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[property.name='getByName']",
          message: "Durable Object stubs come only from apps/worker/src/workspace/cross-project.ts (decision 0004 rule 3).",
        },
        {
          selector: "MemberExpression[property.name='idFromName']",
          message: "Durable Object stubs come only from apps/worker/src/workspace/cross-project.ts (decision 0004 rule 3).",
        },
      ],
    },
  },
);
