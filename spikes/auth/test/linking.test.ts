// Spike 0.10 Step 3 and CVE-2026-53516: account linking with the Task 1.4 config, Google and GitHub mocked.
//
// CVE-2026-53516 / GHSA-g38m-r43w-p2q7 (https://github.com/advisories/GHSA-g38m-r43w-p2q7, fixed in 1.6.11 by
// https://github.com/better-auth/better-auth/pull/9578): before 1.6.11 the OAuth callback's implicit-link gate
// checked only the provider's `email_verified`. An attacker who pre-registered the victim's email through
// `/sign-up/email` (a local row with emailVerified = false) got the victim's later OAuth identity linked to the
// attacker's row, and the link also flipped that row to emailVerified = true. The fix adds the local-side check
// (`account.accountLinking.requireLocalEmailVerified`, default true, deprecated opt-out).
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { authOptions, createAuth } from "../src/auth";
import { app } from "../src/index";
import { getSession, installProviderMock, oauthSignIn, providersOf, usersByEmail, BASE } from "./oauth-mock";

beforeAll(installProviderMock);

/** The deployed Worker's own request path: Hono app -> createAuth(env).handler. */
const worker = (req: Request) => Promise.resolve(app.fetch(req, env));
/** A variant config, for the advisory's exact setup and for the controls. */
const variant = (extra: Partial<BetterAuthOptions>) => {
  const auth = betterAuth({ ...authOptions(env), ...extra });
  return (req: Request) => auth.handler(req);
};

describe("config", () => {
  it("matches Task 1.4: no email+password, linking on, no trusted providers", () => {
    const o = createAuth(env).options;
    expect(o.emailAndPassword?.enabled).toBe(false);
    expect(o.account?.accountLinking?.enabled).toBe(true);
    expect(o.account?.accountLinking?.trustedProviders).toEqual([]);
    expect(Object.keys(o.socialProviders ?? {}).sort()).toEqual(["github", "google"]);
  });
});

describe("Step 3: linking on verified email", () => {
  it("Google then GitHub, both verified, same email -> one user, two accounts", async () => {
    const email = "alice@example.com";
    const g = await oauthSignIn(worker, "google", { sub: "g-alice", email, email_verified: true });
    expect(g.error).toBeNull();
    const github = await oauthSignIn(worker, "github", { id: 1001, login: "alice", email, verified: true });
    expect(github.error).toBeNull();
    const users = await usersByEmail(email);
    expect(users).toHaveLength(1);
    expect(await providersOf(users[0]!.id)).toEqual(["github", "google"]);
    expect((await getSession(worker, github.cookie))?.user.id).toBe(users[0]!.id);
    expect((await getSession(worker, g.cookie))?.user.id).toBe(users[0]!.id);
  });

  it("GitHub then Google, both verified, same email -> one user, two accounts", async () => {
    const email = "bob@example.com";
    expect((await oauthSignIn(worker, "github", { id: 1002, login: "bob", email, verified: true })).error).toBeNull();
    expect((await oauthSignIn(worker, "google", { sub: "g-bob", email, email_verified: true })).error).toBeNull();
    const users = await usersByEmail(email);
    expect(users).toHaveLength(1);
    expect(await providersOf(users[0]!.id)).toEqual(["github", "google"]);
  });

  it("GitHub primary email UNVERIFIED does not link to the existing Google user: error account_not_linked, no new user", async () => {
    const email = "carol@example.com";
    const g = await oauthSignIn(worker, "google", { sub: "g-carol", email, email_verified: true });
    expect(g.error).toBeNull();
    const gh = await oauthSignIn(worker, "github", { id: 1003, login: "carol-or-attacker", email, verified: false });
    expect(gh.status).toBe(302);
    expect(gh.error).toBe("account_not_linked");
    expect(await getSession(worker, gh.cookie)).toBeNull();
    const users = await usersByEmail(email);
    expect(users).toHaveLength(1); // the unique email index leaves no room for a second user either
    expect(await providersOf(users[0]!.id)).toEqual(["google"]);
  });

  it("GitHub UNVERIFIED with a fresh email signs up a new user with emailVerified = false", async () => {
    const email = "dave@example.com";
    const gh = await oauthSignIn(worker, "github", { id: 1004, login: "dave", email, verified: false });
    expect(gh.error).toBeNull();
    const users = await usersByEmail(email);
    expect(users).toHaveLength(1);
    expect(users[0]!.emailVerified).toBe(0);
    expect((await getSession(worker, gh.cookie))?.user.emailVerified).toBe(false);
  });
});

describe("CVE-2026-53516: no auto-link onto a local user whose email is unverified", () => {
  it("advisory setup (email+password on, test-only): attacker pre-registers the victim's email; victim's Google sign-in is refused, not linked", async () => {
    const withPassword = variant({ emailAndPassword: { enabled: true } });
    const email = "victim1@example.com";
    const signUp = await withPassword(
      new Request(`${BASE}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify({ email, password: "attacker-pass-123", name: "Attacker" }),
      }),
    );
    expect(signUp.status).toBe(200);
    const [attacker] = await usersByEmail(email);
    expect(attacker!.emailVerified).toBe(0);

    const victim = await oauthSignIn(withPassword, "google", { sub: "g-victim1", email, email_verified: true });
    expect(victim.error).toBe("account_not_linked");
    expect(await providersOf(attacker!.id)).toEqual(["credential"]); // no google account on the attacker's row
    expect((await usersByEmail(email))[0]!.emailVerified).toBe(0); // and no emailVerified flip
  });

  it("Task 1.4 config: attacker squats the victim's email via an unverified GitHub email; victim's verified Google sign-in is refused, not linked", async () => {
    const email = "victim2@example.com";
    const attacker = await oauthSignIn(worker, "github", { id: 6666, login: "attacker", email, verified: false });
    expect(attacker.error).toBeNull();
    const [row] = await usersByEmail(email);
    expect(row!.emailVerified).toBe(0);

    const victim = await oauthSignIn(worker, "google", { sub: "g-victim2", email, email_verified: true });
    expect(victim.error).toBe("account_not_linked");
    expect(await getSession(worker, victim.cookie)).toBeNull();
    expect(await providersOf(row!.id)).toEqual(["github"]);
    // Safe, but the victim is now locked out of Google sign-in for this email (see the proposal test below).
  });

  it("control: with the pre-1.6.11 behaviour (requireLocalEmailVerified: false) the same flow DOES link - the test detects the bug", async () => {
    const legacy = variant({ account: { accountLinking: { enabled: true, trustedProviders: [], requireLocalEmailVerified: false } } });
    const email = "victim3@example.com";
    expect((await oauthSignIn(legacy, "github", { id: 6667, login: "attacker3", email, verified: false })).error).toBeNull();
    const [row] = await usersByEmail(email);
    const victim = await oauthSignIn(legacy, "google", { sub: "g-victim3", email, email_verified: true });
    expect(victim.error).toBeNull();
    expect(await providersOf(row!.id)).toEqual(["github", "google"]); // victim's Google identity on the attacker's user
    expect((await usersByEmail(email))[0]!.emailVerified).toBe(1); // and the flip
  });

  it("control: advisory setup with the pre-1.6.11 behaviour DOES link the victim's Google identity to the attacker's password user", async () => {
    const legacy = variant({
      emailAndPassword: { enabled: true },
      account: { accountLinking: { enabled: true, trustedProviders: [], requireLocalEmailVerified: false } },
    });
    const email = "victim4@example.com";
    const signUp = await legacy(
      new Request(`${BASE}/api/auth/sign-up/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE },
        body: JSON.stringify({ email, password: "attacker-pass-123", name: "Attacker" }),
      }),
    );
    expect(signUp.status).toBe(200);
    const [attacker] = await usersByEmail(email);
    const victim = await oauthSignIn(legacy, "google", { sub: "g-victim4", email, email_verified: true });
    expect(victim.error).toBeNull();
    expect(await providersOf(attacker!.id)).toEqual(["credential", "google"]);
    expect((await usersByEmail(email))[0]!.emailVerified).toBe(1);
  });
});

describe("proposal for Task 1.4: refuse sign-up when the provider's email is unverified", () => {
  const strict = variant({
    databaseHooks: {
      user: {
        create: {
          before: async (user) => (user.emailVerified ? { data: user } : false),
        },
      },
    },
  });

  it("an unverified GitHub email creates no user, so it cannot squat; the owner then signs in with Google normally", async () => {
    const email = "erin@example.com";
    const gh = await oauthSignIn(strict, "github", { id: 1005, login: "erin-or-attacker", email, verified: false });
    expect(gh.error).toBe("unable_to_create_user");
    expect(await usersByEmail(email)).toHaveLength(0);
    const g = await oauthSignIn(strict, "google", { sub: "g-erin", email, email_verified: true });
    expect(g.error).toBeNull();
    expect(await usersByEmail(email)).toHaveLength(1);
    // and a verified GitHub email still links afterwards
    expect((await oauthSignIn(strict, "github", { id: 1006, login: "erin", email, verified: true })).error).toBeNull();
    expect(await providersOf((await usersByEmail(email))[0]!.id)).toEqual(["github", "google"]);
  });
});
