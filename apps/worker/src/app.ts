import { Hono } from "hono";
import { routePath } from "hono/route";
import { authRoutes } from "./auth/oauth";
import { requireSameOrigin } from "./auth/origin";
import type { Env } from "./env";
import { attachmentRoutes } from "./routes/attachments";
import { avatarRoutes } from "./routes/avatars";
import { clientErrorRoutes } from "./routes/client-errors";
import { devRoutes, requireDevEndpoints } from "./routes/dev";
import { exportRoutes } from "./routes/export";
import { historyRoutes } from "./routes/history";
import { importRoutes } from "./routes/import";
import { inviteRoutes } from "./routes/invites";
import { meRoutes } from "./routes/me";
import { memberRoutes } from "./routes/members";
import { notificationRoutes } from "./routes/notifications";
import { searchRoutes } from "./routes/search";
import { snapshotRoutes } from "./routes/snapshot";
import { syncRoutes } from "./routes/sync";
import { workspaceRoutes } from "./routes/workspaces";
import { authorizeGet, authorizePost } from "./oauth/consent";
import { agentRoutes } from "./oauth/grants";
import { IsolateStart, markRoute } from "./route-mark";

export const app = new Hono<{ Bindings: Env }>();

/** Cold for the first request this Worker isolate handles, warm after (route-mark.ts). The OAuth wrapper
 *  (oauth/provider.ts) shares it for the requests it answers outside Hono. */
export const isolateStart = new IsolateStart();

// This invocation's route mark (route-mark.ts; staging only, TRACE_ROUTES), for the CPU gate to join on (Task 2.10).
// `routePath(c, -1)` is the pattern of the LAST route registered that matches the request, in registration
// order, middleware included. Today that is the handler's (`/api/w/:workspaceId/snapshot`, never the raw
// path), or the last middleware's when no handler matched (`*`, `/api/dev/*`). It drifts if a wildcard
// middleware is registered after a handler it matches (a later `app.route`, or a sub-router's trailing
// `use`): that route would then be labelled with the middleware's pattern. test/route-marks.test.ts pins the labels.
// Read before `next()`: Hono restores `routeIndex` when `next()` returns, so only the index -1 is stable.
app.use("*", async (c, next) => {
  markRoute(c.env, `${c.req.method} ${routePath(c, -1)}`, isolateStart.next());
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
app.route("/api/w", memberRoutes);
app.route("/api/w", notificationRoutes);
app.route("/api/w", attachmentRoutes);
app.route("/api/w", searchRoutes);
app.route("/api/w", historyRoutes);
app.route("/api/w", importRoutes);
app.route("/api/w", exportRoutes);
app.route("/api", avatarRoutes);
app.route("/api", inviteRoutes);
app.route("/api", clientErrorRoutes);
app.route("/api/dev", devRoutes);
app.route("/api/agents", agentRoutes);

// The OAuth authorization endpoint for MCP agents (Task 3.9): outside /api/*, so the POST mounts the same-origin
// check itself. /token and /register stay outside it (the provider serves them; agents send no Origin).
app.get("/authorize", authorizeGet);
app.post("/authorize", requireSameOrigin, authorizePost);
