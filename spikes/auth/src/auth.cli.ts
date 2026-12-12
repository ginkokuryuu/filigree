// Entry point for the Better Auth CLI only (`pnpm auth:generate` writes src/schema.ts from it).
// The CLI needs a module-level instance; the Worker builds one per request through createAuth(env).
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";

export const auth = betterAuth({
  database: drizzleAdapter({}, { provider: "sqlite" }),
  emailAndPassword: { enabled: false },
  socialProviders: {
    google: { clientId: "x", clientSecret: "x", scope: ["openid", "email", "profile"] },
    github: { clientId: "x", clientSecret: "x", scope: ["user:email"] },
  },
  account: { accountLinking: { enabled: true, trustedProviders: [] } },
  telemetry: { enabled: false },
});
