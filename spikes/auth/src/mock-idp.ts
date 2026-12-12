// Fake answers from Google's and GitHub's token and user-info endpoints. Used by the linking tests, and on
// staging by the SPIKE_KEY-gated synthetic callbacks (src/index.ts), so the callback's own code path runs
// unchanged and only the network answers are fake.
export type GoogleProfile = { sub: string; email: string; email_verified: boolean; name?: string };
export type GithubProfile = { id: number; login: string; email: string; verified: boolean; name?: string };
export type MockProfile = { provider: "google"; profile: GoogleProfile } | { provider: "github"; profile: GithubProfile };

const b64url = (o: unknown) => btoa(JSON.stringify(o)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** An unsigned JWT in the shape Google returns. Better Auth's Google getUserInfo() only decodes the id_token
 *  it received over TLS from the token endpoint; it does not verify the signature on that path. */
function googleIdToken(p: GoogleProfile, clientId: string): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = { iss: "https://accounts.google.com", aud: clientId, iat: now, exp: now + 3600, name: p.name ?? "G User", ...p };
  return `${b64url({ alg: "RS256", kid: "test", typ: "JWT" })}.${b64url(payload)}.c2ln`;
}

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

/** The fake answer for a provider URL, or null when the URL is not one of the four provider endpoints. */
export function mockProviderResponse(url: string, m: MockProfile, googleClientId: string): Response | null {
  if (url.startsWith("https://oauth2.googleapis.com/token") && m.provider === "google") {
    return json({ access_token: "g-at", expires_in: 3599, scope: "openid email profile", token_type: "Bearer", id_token: googleIdToken(m.profile, googleClientId) });
  }
  if (url.startsWith("https://github.com/login/oauth/access_token") && m.provider === "github") {
    return json({ access_token: "gh-at", token_type: "bearer", scope: "read:user,user:email" });
  }
  if (url === "https://api.github.com/user" && m.provider === "github") {
    // A GitHub user with no public email: Better Auth then takes the primary address from /user/emails.
    return json({ id: m.profile.id, login: m.profile.login, name: m.profile.name ?? m.profile.login, email: null, avatar_url: null });
  }
  if (url === "https://api.github.com/user/emails" && m.provider === "github") {
    return json([
      { email: m.profile.email, primary: true, verified: m.profile.verified, visibility: "private" },
      { email: `${m.profile.id}+${m.profile.login}@users.noreply.github.com`, primary: false, verified: true, visibility: null },
    ]);
  }
  return null;
}

export const urlOf = (input: RequestInfo | URL): string => (typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
