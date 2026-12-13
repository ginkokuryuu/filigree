import { Hono } from "hono";
import { routePath } from "hono/route";
import { authRoutes } from "./auth/oauth";
import { requireSameOrigin } from "./auth/origin";
import type { Env } from "./env";
import { devRoutes, requireDevEndpoints } from "./routes/dev";
import { meRoutes } from "./routes/me";
import { snapshotRoutes } from "./routes/snapshot";
import { syncRoutes } from "./routes/sync";
import { workspaceRoutes } from "./routes/workspaces";
import { markRoute } from "./tail/trace";

export const app = new Hono<{ Bindings: Env }>();

// The route mark the Tail Worker labels this invocation with (tail/trace.ts): the method and the pattern
// of the last route the request matched, which is its handler's (`/api/w/:workspaceId/snapshot`, never
// the raw path), or the last middleware's when no handler matched (`*`, `/api/dev/*`).
app.use("*", async (c, next) => {
  markRoute(`${c.req.method} ${routePath(c, -1)}`);
  await next();
});

// CSRF: before every /api/* route (the dev-endpoint guard included).
app.use("/api/*", requireSameOrigin);
// Every /api/dev/* route sits behind the dev-endpoint guard, registered before any route is mounted so
// that no /api/dev route can match ahead of it.
app.use("/api/dev/*", requireDevEndpoints);

app.get("/api/health", (c) => c.json({ ok: true }));
app.route("/api/auth", authRoutes);
app.route("/api/me", meRoutes);
app.route("/api/workspaces", workspaceRoutes);
app.route("/api/w", syncRoutes);
app.route("/api/w", snapshotRoutes);
app.route("/api/dev", devRoutes);
