// Which files decision 0004's rule 3 (eslint.config.js) covers: only workspace/cross-project.ts and, since
// Task 2.3, quota/stub.ts (the deployment's quota object, decision 0006) may get a Durable Object stub.
// eslint-fixtures/do-stubs.ts checks that every form of stub access is flagged; this checks where.
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));
const eslint = new ESLint({ cwd: root });
const STUB = 'declare const ns: { getByName(name: string): unknown };\nexport const stub = ns.getByName("quota");\n';

async function stubErrors(filePath: string): Promise<number> {
  const [result] = await eslint.lintText(STUB, { filePath });
  return result!.messages.filter((m) => m.ruleId === "no-restricted-syntax").length;
}

describe("the Durable Object stub rule", () => {
  it("exempts cross-project.ts, the quota object's stub accessor and worker tests", async () => {
    for (const file of ["apps/worker/src/workspace/cross-project.ts", "apps/worker/src/quota/stub.ts", "apps/worker/test/any.test.ts"]) {
      expect(await stubErrors(file), file).toBe(0);
    }
  });

  it("flags every other worker module, the quota object itself included", async () => {
    for (const file of ["apps/worker/src/quota/object.ts", "apps/worker/src/routes/attachments.ts", "apps/worker/src/workspace/hub.ts"]) {
      expect(await stubErrors(file), file).toBe(1);
    }
  });
}, 30_000);
