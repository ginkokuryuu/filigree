// Load for Spike 0.10 against the spike deployed as filigree-staging. One bucket per run:
//   node scripts/load.ts <bucket> <variant> <n> <label>
// buckets: get-session | raw-session | sign-out | callback-google | callback-github | callback-google-new | callback-github-new
//          | raw-callback-google | raw-callback-github (| -new): the Step 4 fallback prototype, src/raw-auth.ts
//          | fetch-probe-google | fetch-probe-github | fetch-probe-none: real outbound provider requests (fix round 1)
// variant: request | isolate
// Requests go one at a time, about 250 ms apart. Each carries `x-spike-run: <label>` (the Tail Worker stores it)
// and `x-spike-variant`. The run's time window is appended to results/windows.jsonl for scripts/graphql.ts.
// Reads SPIKE_KEY from the file named by $SPIKE_KEY_FILE (kept in the scratchpad, never in the repo). Prints only
// status counts: no cookies, tokens or emails.
import { appendFileSync, readFileSync } from "node:fs";

const BASE = "https://filigree-staging.nmh-habib-y.workers.dev";
const [bucket = "", variant = "request", nArg = "50", label = "run"] = process.argv.slice(2);
const n = Number(nArg);
// Only the mint and synthetic-callback buckets need the key; fetch-probe buckets run without it.
const key = process.env.SPIKE_KEY_FILE ? readFileSync(process.env.SPIKE_KEY_FILE, "utf8").trim() : "";
const run = `${label}:${bucket}:${variant}`;
const base = { "x-spike-run": run, "x-spike-variant": variant };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const statuses = new Map<string, number>();
const count = (s: string) => statuses.set(s, (statuses.get(s) ?? 0) + 1);

async function mint(k: number): Promise<string[]> {
  const out: string[] = [];
  while (out.length < k) {
    const res = await fetch(`${BASE}/api/spike/mint`, {
      method: "POST",
      headers: { "x-spike-key": key, "x-spike-run": `${label}:mint`, "content-type": "application/json" },
      body: JSON.stringify({ count: Math.min(25, k - out.length) }),
    });
    if (!res.ok) throw new Error(`mint ${res.status}`);
    out.push(...((await res.json()) as { cookies: string[] }).cookies);
  }
  return out;
}

function cookiesFrom(res: Response): string {
  return res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
}

let seq = 0;
async function callback(provider: "google" | "github", fresh: boolean, raw = false): Promise<string> {
  // Returning user by default: the same synthetic identity every time. `-new` buckets use a new identity per
  // request, which exercises user + account creation.
  seq++;
  const tag = fresh ? `${Date.now().toString(36)}${seq}` : "returning";
  const email = `spike-cb-${provider}-${tag}@example.invalid`;
  const profile =
    provider === "google"
      ? { provider, profile: { sub: `spike-${tag}`, email, email_verified: true } }
      : { provider, profile: { id: fresh ? 900000000 + seq : 900000000, login: `spike-${tag}`, email, verified: true } };
  // raw = the Step 4 fallback prototype (src/raw-auth.ts) instead of Better Auth.
  const start = await fetch(raw ? `${BASE}/api/spike/raw-start/${provider}` : `${BASE}/api/auth/sign-in/social`, {
    method: "POST",
    headers: { ...base, "x-spike-run": `${run}:start`, "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ provider, callbackURL: "/", errorCallbackURL: "/" }),
  });
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");
  const cb = await fetch(`${BASE}/api/${raw ? "spike/raw-callback" : "auth/callback"}/${provider}?code=spike&state=${state}`, {
    redirect: "manual",
    headers: { ...base, cookie: cookiesFrom(start), "x-spike-mock": key, "x-spike-profile": JSON.stringify(profile) },
  });
  const loc = cb.headers.get("location") ?? "";
  const err = loc ? new URL(loc, BASE).searchParams.get("error") : null;
  return `${cb.status}${err ? ` ${err}` : ""}`;
}

const startTime = new Date();
if (bucket === "get-session" || bucket === "raw-session") {
  const [cookie] = await mint(1);
  const path = bucket === "get-session" ? "/api/auth/get-session" : "/api/spike/raw-session";
  for (let i = 0; i < n; i++) {
    const res = await fetch(`${BASE}${path}`, { headers: { ...base, cookie: cookie! } });
    const body = (await res.json()) as { user?: unknown } | null;
    count(`${res.status} ${body?.user ? "user" : "null"}`);
    await sleep(250);
  }
} else if (bucket === "sign-out") {
  const cookies = await mint(n);
  for (const cookie of cookies) {
    const res = await fetch(`${BASE}/api/auth/sign-out`, {
      method: "POST",
      headers: { ...base, cookie, origin: BASE, "content-type": "application/json" },
      body: "{}",
    });
    count(String(res.status));
    await sleep(250);
  }
} else if (bucket.startsWith("callback-") || bucket.startsWith("raw-callback-")) {
  const provider = bucket.includes("google") ? "google" : "github";
  const fresh = bucket.endsWith("-new");
  for (let i = 0; i < n; i++) {
    count(await callback(provider, fresh, bucket.startsWith("raw-")));
    await sleep(250);
  }
} else if (bucket.startsWith("fetch-probe-")) {
  // Fix round 1: the fallback's outbound provider requests against the real hosts, with a bogus code.
  const target = bucket.slice("fetch-probe-".length);
  for (let i = 0; i < n; i++) {
    const res = await fetch(`${BASE}/api/spike/fetch-probe/${target}`, { headers: base });
    const body = (await res.json()) as { statuses: unknown[] };
    count(`${res.status} ${body.statuses.join(",")}`);
    await sleep(250);
  }
} else {
  throw new Error(`unknown bucket ${bucket}`);
}
const endTime = new Date();
appendFileSync(
  new URL("../results/windows.jsonl", import.meta.url),
  `${JSON.stringify({ run, bucket, variant, n, start: startTime.toISOString(), end: endTime.toISOString() })}\n`,
);
console.log(run, Object.fromEntries(statuses), `${startTime.toISOString()} .. ${endTime.toISOString()}`);
