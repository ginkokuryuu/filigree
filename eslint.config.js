import js from "@eslint/js";
import tseslint from "typescript-eslint";

/** The `DurableObjectNamespace` methods that lead to a stub (decision 0004 rule 3), as an esquery regex. */
const STUB_METHODS = "/^(getByName|idFromName|idFromString|newUniqueId)$/";

export default tseslint.config(
  { ignores: ["**/dist", "**/node_modules", ".superpowers", "spikes", "**/.wrangler", "apps/worker/worker-configuration.d.ts", "packages/query/src/lezer/parser.ts", "packages/query/src/lezer/parser.terms.ts"] },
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
    // Decision 0004 rule 3: only cross-project.ts (and worker tests) get Durable Object stubs. Every
    // namespace method that names or makes an id, whether reached as `ns.x`, `ns["x"]` or `const { x } = ns`.
    // The one exception is the deployment's quota object's accessor, quota/stub.ts (Task 2.3, decision 0006).
    // scripts/eslint-do-stubs.test.ts checks which files the rule covers.
    ignores: ["apps/worker/src/workspace/cross-project.ts", "apps/worker/src/quota/stub.ts", "apps/worker/test/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...[
          `MemberExpression[computed=false][property.name=${STUB_METHODS}]`,
          `MemberExpression[computed=true][property.value=${STUB_METHODS}]`,
          `ObjectPattern > Property[key.name=${STUB_METHODS}]`,
          `ObjectPattern > Property[key.value=${STUB_METHODS}]`,
        ].map((selector) => ({
          selector,
          message: "Durable Object stubs come only from apps/worker/src/workspace/cross-project.ts (decision 0004 rule 3).",
        })),
      ],
    },
  },
  {
    // The rule 3 fixture: every flagged line has a disable comment, and an unused one fails lint.
    files: ["eslint-fixtures/**"],
    linterOptions: { reportUnusedDisableDirectives: "error" },
  },
);
