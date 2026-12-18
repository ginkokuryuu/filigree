// Task 4.8: Upgrade verification script (used by .github/workflows/upgrade.yml).
// Checks:
//   1. `GET /api/w/:id/health` reports every host at `latestSchemaVersion` and `totalIssues` unchanged after upgrade.
//   2. Dashboard variable `ALLOWED_EMAIL_DOMAINS` survives a redeploy (`keep_vars: true`, Task 4.7).
//
// Usage:
//   node --experimental-strip-types scripts/upgrade-test.ts --phase=before|after \
//     --url=https://... --dev-key=... --workspace-id=... [--account-id=... --api-token=... --script=...]
import assert from "node:assert/strict";

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

const phase = arg("phase");
const baseUrl = arg("url")?.replace(/\/$/, "");
const devKey = arg("dev-key");
const accountId = arg("account-id");
const apiToken = arg("api-token");
const scriptName = arg("script");
const expectedDomains = arg("allowlist") ?? "upgrade-test.example";

if (!phase || !baseUrl || !devKey) {
  console.error("Usage: upgrade-test.ts --phase=before|after --url=<url> --dev-key=<key> [--workspace-id=<id>]");
  process.exit(2);
}

async function cfSettings(method: "GET" | "PATCH", body?: unknown): Promise<Record<string, unknown>> {
  assert(accountId && apiToken && scriptName, "account-id, api-token, and script are required for allowlist check");
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/${scriptName}/settings`;
  const res = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${apiToken}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = (await res.json()) as { success: boolean; result: Record<string, unknown>; errors?: unknown[] };
  if (!res.ok || !json.success) {
    throw new Error(`Cloudflare settings ${method} failed (${res.status}): ${JSON.stringify(json.errors)}`);
  }
  return json.result;
}

async function main(): Promise<void> {
  if (phase === "before") {
    if (accountId && apiToken && scriptName) {
      const current = await cfSettings("GET");
      const bindings = Array.isArray(current.bindings) ? (current.bindings as { name: string; type: string; text?: string }[]) : [];
      const next = bindings.filter((b) => b.name !== "ALLOWED_EMAIL_DOMAINS");
      next.push({ name: "ALLOWED_EMAIL_DOMAINS", type: "plain_text", text: expectedDomains });
      await cfSettings("PATCH", { bindings: next });
      console.log(`Set dashboard var ALLOWED_EMAIL_DOMAINS=${expectedDomains}`);
    }
    return;
  }

  if (phase === "after") {
    const workspaceId = arg("workspace-id");
    const cookie = arg("cookie");
    assert(workspaceId && cookie, "--workspace-id and --cookie are required for --phase=after");
    const expectedIssues = Number(arg("expected-issues") ?? "0");

    const res = await fetch(`${baseUrl}/api/w/${workspaceId}/health`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200, `GET /api/w/${workspaceId}/health returned ${res.status}`);
    const health = (await res.json()) as {
      latestSchemaVersion: number;
      hosts: { object: string; schemaVersion: number; issueCount: number }[];
      totalIssues: number;
    };
    assert(health.hosts.length >= 1, "expected at least one host");
    for (const h of health.hosts) {
      assert.equal(
        h.schemaVersion,
        health.latestSchemaVersion,
        `host ${h.object} at schema v${h.schemaVersion}, expected v${health.latestSchemaVersion}`,
      );
    }
    if (expectedIssues > 0) {
      assert.equal(health.totalIssues, expectedIssues, `issue count changed across upgrade: ${health.totalIssues} !== ${expectedIssues}`);
    }
    console.log(`Health OK: ${health.hosts.length} host(s) at schema v${health.latestSchemaVersion}, ${health.totalIssues} issues`);

    if (accountId && apiToken && scriptName) {
      const settings = await cfSettings("GET");
      const bindings = Array.isArray(settings.bindings) ? (settings.bindings as { name: string; type: string; text?: string }[]) : [];
      const found = bindings.find((b) => b.name === "ALLOWED_EMAIL_DOMAINS");
      assert.equal(found?.text, expectedDomains, `ALLOWED_EMAIL_DOMAINS did not survive upgrade (got ${JSON.stringify(found)})`);
      console.log(`Allowlist survived upgrade: ALLOWED_EMAIL_DOMAINS=${found?.text}`);
    }
    return;
  }

  console.error(`Unknown phase: ${phase}`);
  process.exit(2);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
