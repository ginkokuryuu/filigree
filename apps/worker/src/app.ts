import { Hono } from "hono";
import { authRoutes } from "./auth/oauth";
import { requireSameOrigin } from "./auth/origin";
import type { Env } from "./env";
import { devRoutes } from "./routes/dev";
import { meRoutes } from "./routes/me";
import { snapshotRoutes } from "./routes/snapshot";
import { syncRoutes } from "./routes/sync";
import { workspaceRoutes } from "./routes/workspaces";

export const app = new Hono<{ Bindings: Env }>();

// CSRF: before every /api/* route (the dev-endpoint guard included).
app.use("/api/*", requireSameOrigin);

app.get("/api/health", (c) => c.json({ ok: true }));
app.route("/api/auth", authRoutes);
app.route("/api/me", meRoutes);
app.route("/api/workspaces", workspaceRoutes);
app.route("/api/w", syncRoutes);
app.route("/api/w", snapshotRoutes);
// Every /api/dev/* route sits behind the dev-endpoint guard (routes/dev.ts).
app.route("/api/dev", devRoutes);
