// The scripts CI and the weekly workflow run with plain `node` (type stripping, no bundler) must load: every module
// they import, transitively, has to resolve under Node's own rules, where an extensionless import fails. Vitest
// resolves those, so only running the script shows it (f898ffd broke `Load (staging)` that way). Each script is started
// with no arguments and no credentials, and must stop at its own argument check, never at module resolution.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Each script, as the workflows run it (relative to the repo root), and the start of what it prints with no arguments. */
const SCRIPTS: [script: string, says: RegExp][] = [
  ["scripts/load-staging.ts", /^Usage: DEV_ENDPOINTS_KEY=<key> node scripts\/load-staging\.ts/m],
  ["scripts/check-cpu-budget.ts", /^Usage: node scripts\/check-cpu-budget\.ts/m],
  ["scripts/cpu-weekly.ts", /^CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set/m],
  ["scripts/measure-invite.ts", /^Usage: DEV_ENDPOINTS_KEY=<key> node scripts\/measure-invite\.ts/m],
  ["scripts/trace-tx.ts", /^Usage: node scripts\/trace-tx\.ts/m],
  ["tools/seed/src/load.ts", /^Usage: DEV_ENDPOINTS_KEY=<key> pnpm seed:load/m],
];

/** The environment without anything that would let a script reach a network service. */
function bareEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of ["DEV_ENDPOINTS_KEY", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "MCP_AGENT_CACHE_KEY"]) delete env[name];
  return env;
}

describe("scripts run on plain node", () => {
  for (const [script, says] of SCRIPTS) {
    it(`${script} loads and stops at its argument check`, () => {
      const run = spawnSync(process.execPath, [script], { cwd: root, env: bareEnv(), encoding: "utf8", timeout: 30_000 });
      const output = `${run.stdout}${run.stderr}`;
      expect(output, script).not.toMatch(/ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED|Cannot find (module|package)|SyntaxError/);
      expect(output, script).toMatch(says);
      expect(run.status, script).not.toBe(0);
    });
  }
});
