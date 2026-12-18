import { env, exports } from "cloudflare:workers";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { countingD1, signIn } from "./helpers";
import {
  BASE,
  count,
  errorOf,
  installProviderMock,
  oauthSignIn,
  outbound,
  readResult,
  resetOutbound,
  setPendingProfile,
  startSignIn,
  usersByEmail,
  worker,
  type Handler,
} from "./oauth-mock";

// The deployed entry point. `redirect: "manual"`, or the fetch would follow a 302 to the provider.
const fetchWorker: Handler = (req) => exports.default.fetch(new Request(req, { redirect: "manual" }));

const sessionsOf = async (userId: string) =>
  (await env.DB.prepare("SELECT * FROM session WHERE user_id = ?").bind(userId).all<Record<string, unknown>>())
    .results;

const signOut = (cookie: string, origin: string | null, extra: Record<string, string> = {}) =>
  fetchWorker(
    new Request(`${BASE}/api/auth/sign-out`, {
      method: "POST",
      headers: { cookie, ...(origin === null ? {} : { origin }), ...extra },
    }),
  );

beforeAll(installProviderMock);

describe("auth", () => {
  it("GET /api/me without cookie -> 401", async () => {
    const res = await fetchWorker(new Request(`${BASE}/api/me`));
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "unauthenticated" });
  });

  it("GET /api/me with a signIn() cookie -> 200 and workspaces: []", async () => {
    const { cookie } = await signIn("u-me");
    const res = await fetchWorker(new Request(`${BASE}/api/me`, { headers: { cookie } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({
      user: { id: "u-me", name: "u-me", email: "u-me@dev.invalid", image: null, providerImage: null },
      workspaces: [],
      // The test pool binds R2 (vitest.config.ts).
      features: { attachments: true },
    });
  });

  it("GET /api/me with an expired session row -> 401", async () => {
    const { cookie } = await signIn("u-expired");
    await env.DB.prepare("UPDATE session SET expires_at = ? WHERE user_id = ?").bind(Date.now() - 1, "u-expired").run();
    const res = await fetchWorker(new Request(`${BASE}/api/me`, { headers: { cookie } }));
    expect(res.status).toBe(401);
  });

  it("/api/auth/providers lists only providers whose secrets exist in the test env", async () => {
    const all = await fetchWorker(new Request(`${BASE}/api/auth/providers`));
    expect(await all.json()).toEqual({ providers: ["google", "github"] });

    const noGithub = worker({ GITHUB_CLIENT_SECRET: undefined });
    const res = await noGithub(new Request(`${BASE}/api/auth/providers`));
    expect(await res.json()).toEqual({ providers: ["google"] });
    // A known but unconfigured provider is 404, and so is an unknown one.
    expect((await noGithub(new Request(`${BASE}/api/auth/github`))).status).toBe(404);
    expect((await fetchWorker(new Request(`${BASE}/api/auth/gitlab`))).status).toBe(404);
    expect((await fetchWorker(new Request(`${BASE}/api/auth/githubx`))).status).toBe(404);

    const none = worker({ GOOGLE_CLIENT_ID: "", GITHUB_CLIENT_ID: undefined });
    expect(await (await none(new Request(`${BASE}/api/auth/providers`))).json()).toEqual({ providers: [] });
  });

  it("sign-out deletes the session row", async () => {
    const { cookie } = await signIn("u-signout");
    expect(await sessionsOf("u-signout")).toHaveLength(1);
    const res = await signOut(cookie, BASE);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(res.headers.getSetCookie().some((c) => /^__Host-filigree_session=;.*max-age=0/i.test(c))).toBe(true);
    expect(await sessionsOf("u-signout")).toHaveLength(0);
    const after = await fetchWorker(new Request(`${BASE}/api/me`, { headers: { cookie } }));
    expect(after.status).toBe(401);
  });

  it("sign-out with foreign Origin -> 403", async () => {
    const { cookie } = await signIn("u-foreign");
    const res = await signOut(cookie, "https://evil.example");
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden_origin" });
    expect(await sessionsOf("u-foreign")).toHaveLength(1);
  });

  it("JSON POST with foreign Origin -> 403", async () => {
    const { cookie } = await signIn("u-json");
    const json = { "content-type": "application/json" };
    for (const origin of ["https://evil.example", "http://filigree.test", null]) {
      const res = await signOut(cookie, origin, json);
      expect(res.status, `origin ${origin}`).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden_origin" });
    }
    expect(await sessionsOf("u-json")).toHaveLength(1);
    // The same request with the request's own origin passes the check.
    const own = await signOut(cookie, BASE, json);
    expect(own.status).toBe(200);
    // GET is not checked.
    const get = await fetchWorker(
      new Request(`${BASE}/api/auth/providers`, { headers: { origin: "https://evil.example" } }),
    );
    expect(get.status).toBe(200);
  });

  it("session stores only the token's hash", async () => {
    const { cookie } = await signIn("u-hash");
    const token = cookie.slice(cookie.indexOf("=") + 1);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const [row] = await sessionsOf("u-hash");
    expect(row).toBeDefined();
    for (const value of Object.values(row!)) expect(String(value)).not.toContain(token);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
    expect(row!.token_hash).toBe(btoa(String.fromCharCode(...hash)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"));
  });

  it("authorization URL asks for the account picker", async () => {
    for (const provider of ["google", "github"] as const) {
      const res = await fetchWorker(new Request(`${BASE}/api/auth/${provider}`));
      expect(res.status).toBe(302);
      const url = new URL(res.headers.get("location")!);
      expect(url.searchParams.get("prompt")).toBe("select_account");
      expect(url.searchParams.get("redirect_uri")).toBe(`${BASE}/api/auth/callback/${provider}`);
      expect(url.searchParams.get("state")).toBeTruthy();
      const cookie = res.headers.getSetCookie().find((c) => c.startsWith("__Host-filigree_oauth="));
      expect(cookie).toBeDefined();
      for (const attr of [/;\s*HttpOnly/i, /;\s*Secure/i, /;\s*SameSite=Lax/i, /;\s*Path=\/(;|$)/i, /;\s*Max-Age=600/i]) {
        expect(cookie).toMatch(attr);
      }
      if (provider === "google") {
        expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
        expect(url.searchParams.get("scope")).toBe("openid email profile");
        expect(url.searchParams.get("code_challenge_method")).toBe("S256");
        expect(url.searchParams.get("code_challenge")).toBeTruthy();
      } else {
        expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
        expect(url.searchParams.get("scope")).toBe("user:email");
      }
    }
  });

  it("callback with a mismatched state is refused", async () => {
    const handler = worker();
    setPendingProfile({ provider: "google", profile: { sub: "g-state", email: "state@example.com", email_verified: true } });
    const sessions = await count("session");
    const google = await startSignIn(handler, "google");
    const github = await startSignIn(handler, "github");
    const cases: [string, "google" | "github", string, string][] = [
      ["states differ", "google", `state=${google.state}x`, google.cookie],
      ["no state cookie", "google", `state=${google.state}`, ""],
      ["no state in the query", "google", "", google.cookie],
      ["a GitHub cookie on the Google callback", "google", `state=${github.state}`, github.cookie],
      ["a Google cookie on the GitHub callback", "github", `state=${google.state}`, google.cookie],
      ["empty states on both sides", "google", "state=", "__Host-filigree_oauth=google..some-verifier"],
    ];
    for (const [name, provider, query, cookie] of cases) {
      const res = await handler(
        new Request(`${BASE}/api/auth/callback/${provider}?code=test-code&${query}`, {
          headers: cookie ? { cookie } : {},
        }),
      );
      const r = await readResult(res, cookie);
      expect(r.status, name).toBe(400);
      expect(r.error, name).toBe("state_mismatch");
      expect(r.stateCleared, name).toBe(true);
      expect(r.cookie, name).not.toContain("__Host-filigree_session");
    }
    expect(await count("session")).toBe(sessions);
  });

  it("Google id_token with a wrong iss, aud or exp is refused", async () => {
    const handler = worker();
    const sessions = await count("session");
    const past = Math.floor(Date.now() / 1000) - 10;
    for (const claims of [{ iss: "https://evil.example" }, { aud: "someone-else" }, { exp: past }]) {
      const r = await oauthSignIn(handler, "google", {
        sub: "g-idt",
        email: "idt@example.com",
        email_verified: true,
        claims,
      });
      expect(r.error, JSON.stringify(claims)).toBe("invalid_id_token");
      expect(r.stateCleared).toBe(true);
    }
    expect(await count("session")).toBe(sessions);
    // The bare-host issuer form is accepted.
    const ok = await oauthSignIn(handler, "google", {
      sub: "g-idt-ok",
      email: "idt-ok@example.com",
      email_verified: true,
      claims: { iss: "accounts.google.com" },
    });
    expect(ok.status).toBe(302);
    expect(ok.error).toBeNull();
  });

  it("provider error or failed code exchange shows oauth_failed", async () => {
    const handler = worker();
    const sessions = await count("session");
    setPendingProfile({ provider: "google", profile: { sub: "g-fail", email: "fail@example.com", email_verified: true } });
    for (const query of ["error=access_denied", "code=", "no-code=1"]) {
      const { state, cookie } = await startSignIn(handler, "google");
      const res = await handler(
        new Request(`${BASE}/api/auth/callback/google?${query}&state=${state}`, { headers: { cookie } }),
      );
      const r = await readResult(res, cookie);
      expect(r.status, query).toBe(400);
      expect(r.error, query).toBe("oauth_failed");
      expect(r.stateCleared, query).toBe(true);
    }
    const r = await oauthSignIn(handler, "google", {
      sub: "g-fail",
      email: "fail@example.com",
      email_verified: true,
      tokenStatus: 400,
    });
    expect(r.error).toBe("oauth_failed");
    expect(r.stateCleared).toBe(true);
    expect(await count("session")).toBe(sessions);
  });

  it("a wrong PKCE verifier shows oauth_failed", async () => {
    const handler = worker();
    const sessions = await count("session");
    setPendingProfile({ provider: "google", profile: { sub: "g-pkce", email: "pkce@example.com", email_verified: true } });
    const { state, cookie } = await startSignIn(handler, "google");
    // Same provider and state, another verifier: the token endpoint's S256 check fails.
    const tampered = cookie.replace(/\.[^.;]+$/, ".a-different-verifier-than-the-one-in-the-url");
    expect(tampered).not.toBe(cookie);
    const res = await handler(
      new Request(`${BASE}/api/auth/callback/google?code=test-code&state=${state}`, { headers: { cookie: tampered } }),
    );
    const r = await readResult(res, tampered);
    expect(r.error).toBe("oauth_failed");
    expect(r.stateCleared).toBe(true);
    expect(await count("session")).toBe(sessions);
  });

  it("Google id_token missing, malformed or without sub or email is refused", async () => {
    const handler = worker();
    const sessions = await count("session");
    const profile = { sub: "g-idt2", email: "idt2@example.com", email_verified: true };
    const variants: [string, Partial<{ idToken: string | null; claims: Record<string, unknown> }>][] = [
      ["no id_token", { idToken: null }],
      ["not a JWT", { idToken: "not-a-jwt" }],
      ["payload not JSON", { idToken: "eyJhbGciOiJSUzI1NiJ9.bm90IGpzb24.c2ln" }],
      ["no sub", { claims: { sub: undefined } }],
      ["no email", { claims: { email: undefined } }],
    ];
    for (const [name, variant] of variants) {
      const r = await oauthSignIn(handler, "google", { ...profile, ...variant });
      expect(r.error, name).toBe("invalid_id_token");
      expect(r.stateCleared, name).toBe(true);
    }
    expect(await count("session")).toBe(sessions);
  });

  it("GitHub token error, or /user or /user/emails failing, shows oauth_failed", async () => {
    const handler = worker();
    const sessions = await count("session");
    const profile = { id: 7100, login: "ghfail", email: "ghfail@example.com", verified: true };
    for (const variant of [{ tokenError: true }, { fail: "user" as const }, { fail: "emails" as const }]) {
      const r = await oauthSignIn(handler, "github", { ...profile, ...variant });
      expect(r.error, JSON.stringify(variant)).toBe("oauth_failed");
      expect(r.stateCleared).toBe(true);
    }
    expect(await count("session")).toBe(sessions);
    expect(await usersByEmail("ghfail@example.com")).toHaveLength(0);
  });

  it("a successful sign-in sets the session cookie and clears the state cookie", async () => {
    for (const r of [
      await oauthSignIn(worker(), "google", { sub: "g-ok", email: "ok@example.com", email_verified: true }),
      await oauthSignIn(worker(), "github", { id: 7200, login: "ok2", email: "ok2@example.com", verified: true }),
    ]) {
      expect(r.status).toBe(302);
      expect(r.location).toBe("/?signed-in=1");
      expect(r.stateCleared).toBe(true);
      const session = r.setCookies.filter((c) => c.startsWith("__Host-filigree_session="));
      expect(session).toHaveLength(1);
      expect(session[0]).toMatch(/^__Host-filigree_session=[A-Za-z0-9_-]{43};/);
      for (const attr of [/;\s*HttpOnly/i, /;\s*Secure/i, /;\s*SameSite=Lax/i, /;\s*Path=\/(;|$)/i, /;\s*Max-Age=604800/i]) {
        expect(session[0]).toMatch(attr);
      }
    }
  });

  describe("callback does one D1 read and one batched write", () => {
    const d1 = countingD1(env.DB);
    const { calls, shape } = d1;
    const countingDb = d1.db;

    beforeEach(() => {
      d1.reset();
      resetOutbound();
    });

    const handler = worker({ DB: countingDb });

    it("a new user: 1 read, 1 write batch; Google's token request is the only outbound call", async () => {
      const r = await oauthSignIn(handler, "google", { sub: "g-count", email: "count@example.com", email_verified: true });
      expect(r.status).toBe(302);
      expect(shape()).toEqual(["read", "write:batch"]);
      expect(outbound).toEqual(["https://oauth2.googleapis.com/token"]);
    });

    it("a returning user: 1 read, 1 write batch", async () => {
      await oauthSignIn(handler, "google", { sub: "g-count2", email: "count2@example.com", email_verified: true });
      d1.reset();
      resetOutbound();
      const r = await oauthSignIn(handler, "google", { sub: "g-count2", email: "count2@example.com", email_verified: true });
      expect(r.status).toBe(302);
      expect(shape()).toEqual(["read", "write:batch"]);
    });

    it("a sign-up with an invite: 1 read (one SELECT, the invite folded in), 1 write batch", async () => {
      const owner = "u-invite-count";
      const workspaceId = crypto.randomUUID();
      const token = "a".repeat(43);
      const hash = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))))
        .replace(/=+$/, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
      await env.DB.batch([
        env.DB.prepare("INSERT INTO user (id, email, email_verified, created_at, updated_at) VALUES (?, ?, 1, 0, 0)").bind(owner, `${owner}@x.example`),
        env.DB.prepare("INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, 'W', ?, ?, 0)").bind(workspaceId, workspaceId, owner),
        env.DB.prepare(
          "INSERT INTO invites (id, workspace_id, token_hash, role, created_by, created_at, expires_at) VALUES (?, ?, ?, 'member', ?, 0, ?)",
        ).bind(crypto.randomUUID(), workspaceId, hash, owner, Date.now() + 60_000),
      ]);
      d1.reset();
      const listed = worker({ DB: countingDb, ALLOWED_EMAIL_DOMAINS: "allowed.example" });
      const r = await oauthSignIn(listed, "google", { sub: "g-count-inv", email: "count-inv@elsewhere.example", email_verified: true }, token);
      expect(r.status).toBe(302);
      expect(r.location).toBe(`/invite/${token}?signed-in=1`);
      expect(shape()).toEqual(["read", "write:batch"]);
      // The same round trip as a sign-in without an invite: one statement read with `first`, not a batch.
      expect(calls[0]).toMatchObject({ kind: "first" });
      expect(calls[0]!.sql).toHaveLength(1);
      expect(calls[0]!.sql[0]).toMatch(/\bJOIN invites\b/);
    });

    it("a new link: 1 read, 1 write batch; GitHub's three requests are the only outbound calls", async () => {
      await oauthSignIn(handler, "google", { sub: "g-count3", email: "count3@example.com", email_verified: true });
      d1.reset();
      resetOutbound();
      const r = await oauthSignIn(handler, "github", { id: 7003, login: "count3", email: "count3@example.com", verified: true });
      expect(r.status).toBe(302);
      expect(shape()).toEqual(["read", "write:batch"]);
      expect([...outbound].sort()).toEqual([
        "https://api.github.com/user",
        "https://api.github.com/user/emails",
        "https://github.com/login/oauth/access_token",
      ]);
    });
  });

  it("existing user outside the allowlist is blocked when they have no workspace, and allowed once in a workspace", async () => {
    const email = "outsider@elsewhere.example";
    const profile = { sub: "g-outsider-later", email, email_verified: true };
    // Signed up before the allowlist was configured.
    const first = await oauthSignIn(worker(), "google", profile);
    expect(first.status).toBe(302);
    const [user] = await usersByEmail(email);
    expect(user).toBeDefined();

    // Now the deployer enables ALLOWED_EMAILS for someone else: outsider has 0 workspaces -> blocked.
    const restricted = worker({ ALLOWED_EMAILS: "owner@allowed.example" });
    const blocked = await oauthSignIn(restricted, "google", profile);
    expect(blocked.status).toBe(400);
    expect(blocked.error).toBe("signup_not_allowed");

    // Once added to a workspace (e.g. invited external teammate), they can sign back in.
    const wsId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, 'W', ?, ?, 0)").bind(wsId, wsId, user!.id),
      env.DB.prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?)").bind(wsId, user!.id),
    ]);
    const allowed = await oauthSignIn(restricted, "google", profile);
    expect(allowed.status).toBe(302);
  });

  it("a refusal page is a friendly 400 with a link back to sign-in", async () => {
    const res = await worker()(new Request(`${BASE}/api/auth/callback/google?code=x&state=y`));
    expect(res.status).toBe(400);
    expect(await errorOf(res)).toBe("state_mismatch");
    expect(await res.text()).toContain('href="/sign-in"');
  });
});
