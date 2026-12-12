// The auth config the spike measures. It mirrors plan Task 1.4's `createAuth(env)`:
// - Google (scopes openid email profile) and GitHub (scope user:email), each only when its client ID is set;
// - emailAndPassword disabled;
// - accountLinking enabled with no trusted providers, so an OAuth identity links to an existing user only when
//   the provider says the email is verified (and, since 1.6.11, the local user's email is verified too).
// The instance is built per request, because bindings are per request (Task 1.4 Step 3).
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "./schema";

export interface AuthEnv {
  DB: D1Database;
  BETTER_AUTH_URL: string;
  BETTER_AUTH_SECRET: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
}

export function authOptions(env: AuthEnv) {
  const socialProviders: NonNullable<BetterAuthOptions["socialProviders"]> = {};
  if (env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) {
    socialProviders.google = {
      clientId: env.GOOGLE_CLIENT_ID,
      clientSecret: env.GOOGLE_CLIENT_SECRET,
      scope: ["openid", "email", "profile"],
    };
  }
  if (env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) {
    socialProviders.github = {
      clientId: env.GITHUB_CLIENT_ID,
      clientSecret: env.GITHUB_CLIENT_SECRET,
      scope: ["user:email"],
    };
  }
  return {
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(drizzle(env.DB, { schema }), { provider: "sqlite", schema }),
    emailAndPassword: { enabled: false },
    socialProviders,
    account: { accountLinking: { enabled: true, trustedProviders: [] } },
    telemetry: { enabled: false },
  } satisfies BetterAuthOptions;
}

export function createAuth(env: AuthEnv) {
  return betterAuth(authOptions(env));
}
