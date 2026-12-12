// Where does the callback's CPU go? Runs the same Better Auth config in Node 26 against SQLite (node:sqlite behind
// Drizzle's sqlite-proxy driver, so the Drizzle adapter code path is the deployed one; only the driver differs from
// D1), with Google and GitHub answered by src/mock-idp.ts, and times each phase in a loop. Run with --cpu-prof to
// get a V8 profile, then `node scripts/profile-summary.ts <file.cpuprofile>` attributes self time by package.
//   node --cpu-prof --cpu-prof-dir=<scratch> scripts/profile.ts [iterations]
// Node's JIT on a dev machine is not workerd on Cloudflare: absolute ms differ; the split between phases is what
// this is for.
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "../src/schema.ts";
import { mockProviderResponse, urlOf, type MockProfile } from "../src/mock-idp.ts";

const N = Number(process.argv[2] ?? "300");
const BASE = "https://filigree-staging.nmh-habib-y.workers.dev";

const sqlite = new DatabaseSync(":memory:");
const migrations = new URL("../migrations/", import.meta.url);
for (const f of readdirSync(migrations).filter((f) => f.endsWith(".sql")).sort()) {
  for (const stmt of readFileSync(new URL(f, migrations), "utf8").split("--> statement-breakpoint")) if (stmt.trim()) sqlite.exec(stmt);
}
const db = drizzle(async (sql, params, method) => {
  const st = sqlite.prepare(sql);
  st.setReturnArrays(true);
  if (method === "run") {
    st.run(...(params as never[]));
    return { rows: [] };
  }
  if (method === "get") return { rows: (st.get(...(params as never[])) as unknown as unknown[]) ?? [] };
  return { rows: st.all(...(params as never[])) as unknown as unknown[][] };
}, { schema });

const options = {
  baseURL: BASE,
  secret: "profile-secret-profile-secret-0123456789",
  database: drizzleAdapter(db, { provider: "sqlite", schema }),
  emailAndPassword: { enabled: false },
  socialProviders: {
    google: { clientId: "g", clientSecret: "g", scope: ["openid", "email", "profile"] },
    github: { clientId: "h", clientSecret: "h", scope: ["user:email"] },
  },
  account: { accountLinking: { enabled: true, trustedProviders: [] } },
  telemetry: { enabled: false },
  logger: { disabled: true },
} as const;

let mock: MockProfile | null = null;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const res = mock && mockProviderResponse(urlOf(input), mock, "g");
  if (!res) throw new Error(`unexpected fetch ${urlOf(input)}`);
  return res;
}) as typeof fetch;

const cookiesFrom = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const phases: Record<string, number[]> = {};
async function timed<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t = performance.now();
  const r = await fn();
  (phases[name] ??= []).push(performance.now() - t);
  return r;
}

const isolate = betterAuth(options);
for (let i = 0; i < N; i++) {
  const auth = await timed("A: betterAuth() + first handler setup (construct only)", async () => betterAuth(options));
  const provider = i % 2 ? "github" : "google";
  mock = provider === "google" ? { provider, profile: { sub: "p-g", email: "prof@example.invalid", email_verified: true } } : { provider, profile: { id: 42, login: "prof", email: "prof@example.invalid", verified: true } };
  const start = await timed(`sign-in/social (${provider})`, () =>
    auth.handler(new Request(`${BASE}/api/auth/sign-in/social`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ provider, callbackURL: "/" }) })),
  );
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");
  const cb = await timed(`callback ${provider} (variant A: fresh instance)`, () => auth.handler(new Request(`${BASE}/api/auth/callback/${provider}?code=x&state=${state}`, { headers: { cookie: cookiesFrom(start) } })));
  if (cb.status !== 302 || (cb.headers.get("location") ?? "").includes("error")) throw new Error(`callback ${cb.status} ${cb.headers.get("location")}`);
  const cookie = cookiesFrom(cb);
  await timed("get-session (variant A)", () => betterAuth(options).handler(new Request(`${BASE}/api/auth/get-session`, { headers: { cookie } })));
  await timed("get-session (variant B: isolate instance)", () => isolate.handler(new Request(`${BASE}/api/auth/get-session`, { headers: { cookie } })));
  await timed("sign-out (variant B)", () => isolate.handler(new Request(`${BASE}/api/auth/sign-out`, { method: "POST", headers: { cookie, origin: BASE, "content-type": "application/json" }, body: "{}" })));
}
const pct = (s: number[], p: number) => s[Math.max(0, Math.ceil((p / 100) * s.length) - 1)]!;
console.log(`Node ${process.version}, ${N} iterations; ms, wall time of in-memory work (no network), last half only:`);
for (const [k, v] of Object.entries(phases)) {
  const s = v.slice(Math.floor(v.length / 2)).sort((a, b) => a - b);
  console.log(`${k.padEnd(52)} p50 ${pct(s, 50).toFixed(2)}  p99 ${pct(s, 99).toFixed(2)}  first ${v[0]!.toFixed(1)}`);
}
