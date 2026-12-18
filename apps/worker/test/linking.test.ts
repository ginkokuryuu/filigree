// Account linking and the sign-up allowlist, ported from spikes/auth/test/linking.test.ts (decision 0005).
//
// CVE-2026-53516 / GHSA-g38m-r43w-p2q7 (https://github.com/advisories/GHSA-g38m-r43w-p2q7): Better Auth before
// 1.6.11 linked an OAuth identity onto a local user whose email was unverified, checking only the provider's
// `email_verified`. An attacker who pre-registered the victim's email got the victim's later sign-in linked to
// the attacker's row, which was also flipped to verified. Our linking rule checks both sides, and our code never
// creates an unverified user, so the tests below insert one directly to reproduce the advisory's setup.
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { count, installProviderMock, me, oauthSignIn, providersOf, usersByEmail, worker } from "./oauth-mock";

beforeAll(installProviderMock);

const app = worker();
const NOT_VERIFIED_TEXT = "Verify your primary email on GitHub, or sign in with Google.";
const LIMITED_TEXT = "Sign-up on this Filigree is limited. Ask a workspace admin for an invite link.";

describe("linking", () => {
  it("Google then GitHub with the same verified email link to one user", async () => {
    const email = "alice@example.com";
    const g = await oauthSignIn(app, "google", { sub: "g-alice", email, email_verified: true });
    expect(g.status).toBe(302);
    expect(g.location).toBe("/?signed-in=1");
    expect(g.error).toBeNull();
    const gh = await oauthSignIn(app, "github", { id: 1001, login: "alice", email, verified: true });
    expect(gh.error).toBeNull();
    const users = await usersByEmail(email);
    expect(users).toHaveLength(1);
    expect(await providersOf(users[0]!.id)).toEqual(["github", "google"]);
    expect((await me(app, gh.cookie))?.id).toBe(users[0]!.id);
    expect((await me(app, g.cookie))?.id).toBe(users[0]!.id);
  });

  it("GitHub then Google with the same verified email link to one user", async () => {
    const email = "bob@example.com";
    expect((await oauthSignIn(app, "github", { id: 1002, login: "bob", email, verified: true })).error).toBeNull();
    expect((await oauthSignIn(app, "google", { sub: "g-bob", email, email_verified: true })).error).toBeNull();
    const users = await usersByEmail(email);
    expect(users).toHaveLength(1);
    expect(await providersOf(users[0]!.id)).toEqual(["github", "google"]);
  });

  it("email case does not split a user", async () => {
    const g = await oauthSignIn(app, "google", { sub: "g-ann", email: "Ann@Example.COM", email_verified: true });
    expect(g.error).toBeNull();
    const gh = await oauthSignIn(app, "github", { id: 1010, login: "ann", email: " ann@example.com ", verified: true });
    expect(gh.error).toBeNull();
    const users = await usersByEmail("ann@example.com");
    expect(users).toHaveLength(1);
    expect(users[0]!.email).toBe("ann@example.com");
    expect(await usersByEmail("Ann@Example.COM")).toHaveLength(0);
    expect(await providersOf(users[0]!.id)).toEqual(["github", "google"]);
  });

  it("Kelvin sign does not link to an ASCII address", async () => {
    // U+212A KELVIN SIGN: full Unicode lowercasing turns it into ASCII "k".
    const kelvin = "Kate@example.com";
    expect(kelvin.toLowerCase()).toBe("kate@example.com");
    const g = await oauthSignIn(app, "google", { sub: "g-kate", email: "kate@example.com", email_verified: true });
    expect(g.error).toBeNull();
    const [kate] = await usersByEmail("kate@example.com");

    const gh = await oauthSignIn(app, "github", { id: 1030, login: "kelvin", email: kelvin, verified: true });
    expect(gh.error).toBeNull(); // a separate, new user
    expect((await me(app, gh.cookie))?.id).not.toBe(kate!.id);
    expect(await providersOf(kate!.id)).toEqual(["google"]);
    expect(await usersByEmail(kelvin)).toHaveLength(1);

    const listed = worker({ ALLOWED_EMAILS: "kate@kelvin.example" });
    const r = await oauthSignIn(listed, "google", { sub: "g-kelvin2", email: "Kate@kelvin.example", email_verified: true });
    expect(r.error).toBe("signup_not_allowed");
  });

  it("IDN email is stored in punycode form", async () => {
    const g = await oauthSignIn(app, "google", { sub: "g-di", email: "di@bücher.example", email_verified: true });
    expect(g.error).toBeNull();
    const gh = await oauthSignIn(app, "github", { id: 1031, login: "di", email: "di@xn--bcher-kva.example", verified: true });
    expect(gh.error).toBeNull();
    const users = await usersByEmail("di@xn--bcher-kva.example");
    expect(users).toHaveLength(1);
    expect(await usersByEmail("di@bücher.example")).toHaveLength(0);
    expect(await providersOf(users[0]!.id)).toEqual(["github", "google"]);
  });

  it("unverified GitHub email does not link to an existing Google user", async () => {
    const email = "carol@example.com";
    expect((await oauthSignIn(app, "google", { sub: "g-carol", email, email_verified: true })).error).toBeNull();
    const users = await count("user");
    const gh = await oauthSignIn(app, "github", { id: 1003, login: "carol-or-attacker", email, verified: false });
    expect(gh.status).toBe(400);
    expect(gh.error).toBe("account_not_linked");
    expect(gh.html).toContain(NOT_VERIFIED_TEXT);
    expect(gh.stateCleared).toBe(true);
    expect(await me(app, gh.cookie)).toBeNull();
    expect(await count("user")).toBe(users);
    const [row] = await usersByEmail(email);
    expect(await providersOf(row!.id)).toEqual(["google"]);
  });

  it("unverified GitHub email with a new address creates no user", async () => {
    const email = "dave@example.com";
    const gh = await oauthSignIn(app, "github", { id: 1004, login: "dave", email, verified: false });
    expect(gh.status).toBe(400);
    expect(gh.error).toBe("email_not_verified");
    expect(gh.html).toContain(NOT_VERIFIED_TEXT);
    expect(await usersByEmail(email)).toHaveLength(0);
  });

  it("GitHub uses only the primary email", async () => {
    const noPrimary = await oauthSignIn(app, "github", {
      id: 1020,
      login: "eve",
      email: "eve@example.com",
      verified: true,
      emails: [{ email: "eve@example.com", primary: false, verified: true }],
    });
    expect(noPrimary.error).toBe("email_not_verified");
    expect(await usersByEmail("eve@example.com")).toHaveLength(0);

    const unverifiedPrimary = await oauthSignIn(app, "github", {
      id: 1021,
      login: "fay",
      email: "fay@example.com",
      verified: false,
      emails: [
        { email: "fay@example.com", primary: true, verified: false },
        { email: "fay@other.example", primary: false, verified: true },
      ],
    });
    expect(unverifiedPrimary.error).toBe("email_not_verified");
    expect(await usersByEmail("fay@example.com")).toHaveLength(0);
    expect(await usersByEmail("fay@other.example")).toHaveLength(0);
  });

  describe("CVE-2026-53516: no link onto a local user whose email is unverified", () => {
    it("verified Google sign-in does not link onto an unverified local user", async () => {
      const email = "victim1@example.com";
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at) VALUES (?, ?, ?, 0, NULL, ?, ?)",
      )
        .bind("u-attacker1", "Attacker", email, now, now)
        .run();
      const victim = await oauthSignIn(app, "google", { sub: "g-victim1", email, email_verified: true });
      expect(victim.error).toBe("account_not_linked");
      expect(await me(app, victim.cookie)).toBeNull();
      expect(await providersOf("u-attacker1")).toEqual([]);
      expect((await usersByEmail(email))[0]!.emailVerified).toBe(0);
    });

    it("an unverified GitHub email cannot claim an address; the owner then signs in with Google", async () => {
      const email = "victim2@example.com";
      const attacker = await oauthSignIn(app, "github", { id: 6666, login: "attacker", email, verified: false });
      expect(attacker.error).toBe("email_not_verified");
      expect(await usersByEmail(email)).toHaveLength(0);

      const owner = await oauthSignIn(app, "google", { sub: "g-victim2", email, email_verified: true });
      expect(owner.error).toBeNull();
      const users = await usersByEmail(email);
      expect(users).toHaveLength(1);
      expect(users[0]!.emailVerified).toBe(1);
      expect((await me(app, owner.cookie))?.id).toBe(users[0]!.id);

      const github = await oauthSignIn(app, "github", { id: 6667, login: "victim2", email, verified: true });
      expect(github.error).toBeNull();
      expect(await providersOf(users[0]!.id)).toEqual(["github", "google"]);
    });
  });
});

describe("allowlist", () => {
  it("unset allowlist leaves sign-up open", async () => {
    const unset = await oauthSignIn(worker(), "google", { sub: "g-open1", email: "open1@nowhere.example", email_verified: true });
    expect(unset.error).toBeNull();
    expect(await usersByEmail("open1@nowhere.example")).toHaveLength(1);

    const empty = worker({ ALLOWED_EMAIL_DOMAINS: "", ALLOWED_EMAILS: "" });
    const r = await oauthSignIn(empty, "google", { sub: "g-open2", email: "open2@nowhere.example", email_verified: true });
    expect(r.error).toBeNull();
    expect(await usersByEmail("open2@nowhere.example")).toHaveLength(1);
  });

  it("allowlist refuses a new user outside the list", async () => {
    const listed = worker({ ALLOWED_EMAIL_DOMAINS: "allowed.example", ALLOWED_EMAILS: "boss@corp.example" });
    const r = await oauthSignIn(listed, "google", { sub: "g-out", email: "out@outside.example", email_verified: true });
    expect(r.status).toBe(400);
    expect(r.error).toBe("signup_not_allowed");
    expect(r.html).toContain(LIMITED_TEXT);
    expect(r.html).not.toContain("allowed.example");
    expect(r.html).not.toContain("boss@corp.example");
    expect(r.stateCleared).toBe(true);
    expect(await usersByEmail("out@outside.example")).toHaveLength(0);
  });

  it("allowlist admits a listed domain and a listed email", async () => {
    const byDomain = worker({ ALLOWED_EMAIL_DOMAINS: " Example.com ," });
    const ann = await oauthSignIn(byDomain, "google", { sub: "g-al-ann", email: "ann@example.com", email_verified: true });
    expect(ann.error).toBeNull();

    const byEmail = worker({ ALLOWED_EMAILS: "x@y.example, Bo@Other.org" });
    const bo = await oauthSignIn(byEmail, "github", { id: 2001, login: "bo", email: "bo@other.org", verified: true });
    expect(bo.error).toBeNull();
    expect(await usersByEmail("bo@other.org")).toHaveLength(1);
    // A listed email admits that address only, not its domain.
    const cy = await oauthSignIn(byEmail, "google", { sub: "g-al-cy", email: "cy@other.org", email_verified: true });
    expect(cy.error).toBe("signup_not_allowed");
  });

  it("allowlist never blocks an existing workspace member or linking", async () => {
    const email = "early@outside.example";
    expect((await oauthSignIn(worker(), "google", { sub: "g-early", email, email_verified: true })).error).toBeNull();
    const [existing] = await usersByEmail(email);
    const wsId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, 'W', ?, ?, 0)").bind(wsId, wsId, existing!.id),
      env.DB.prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?)").bind(wsId, existing!.id),
    ]);
    const listed = worker({ ALLOWED_EMAIL_DOMAINS: "allowed.example" });
    const again = await oauthSignIn(listed, "google", { sub: "g-early", email, email_verified: true });
    expect(again.error).toBeNull();
    const link = await oauthSignIn(listed, "github", { id: 2002, login: "early", email, verified: true });
    expect(link.error).toBeNull();
    const [row] = await usersByEmail(email);
    expect(await providersOf(row!.id)).toEqual(["github", "google"]);
  });

  it("subdomain does not match unless listed", async () => {
    const parent = worker({ ALLOWED_EMAIL_DOMAINS: "example.com" });
    const r = await oauthSignIn(parent, "google", { sub: "g-cy", email: "cy@eu.example.com", email_verified: true });
    expect(r.error).toBe("signup_not_allowed");
    const sub = worker({ ALLOWED_EMAIL_DOMAINS: "example.com,eu.example.com" });
    expect((await oauthSignIn(sub, "google", { sub: "g-cy", email: "cy@eu.example.com", email_verified: true })).error).toBeNull();
  });

  it("IDN domain matches its punycode form", async () => {
    const unicodeList = worker({ ALLOWED_EMAIL_DOMAINS: "bücher.example" });
    // Two different addresses, so each sign-in is a sign-up and goes through the allowlist.
    const a = await oauthSignIn(unicodeList, "google", { sub: "g-ida", email: "ida@xn--bcher-kva.example", email_verified: true });
    expect(a.error).toBeNull();
    const asciiList = worker({ ALLOWED_EMAIL_DOMAINS: "xn--bcher-kva.example" });
    const b = await oauthSignIn(asciiList, "google", { sub: "g-idb", email: "idb@bücher.example", email_verified: true });
    expect(b.error).toBeNull();
    expect(await usersByEmail("ida@xn--bcher-kva.example")).toHaveLength(1);
    expect(await usersByEmail("idb@xn--bcher-kva.example")).toHaveLength(1);
  });

  it("GitHub primary outside the allowlist fails closed", async () => {
    const listed = worker({ ALLOWED_EMAIL_DOMAINS: "allowed.example" });
    const r = await oauthSignIn(listed, "github", {
      id: 2003,
      login: "gus",
      email: "gus@outside.example",
      verified: true,
      emails: [
        { email: "gus@outside.example", primary: true, verified: true },
        { email: "gus@allowed.example", primary: false, verified: true },
      ],
    });
    expect(r.error).toBe("signup_not_allowed");
    expect(await usersByEmail("gus@outside.example")).toHaveLength(0);
    expect(await usersByEmail("gus@allowed.example")).toHaveLength(0);
  });
});
