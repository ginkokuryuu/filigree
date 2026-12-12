import { Hono } from "hono";
import { authRoutes } from "./auth/oauth";
import { requireSameOrigin } from "./auth/origin";
import type { Env } from "./env";
import { meRoutes } from "./routes/me";
import { syncRoutes } from "./routes/sync";

export const app = new Hono<{ Bindings: Env }>();

// CSRF: before every /api/* route.
app.use("/api/*", requireSameOrigin);

app.get("/api/health", (c) => c.json({ ok: true }));
app.route("/api/auth", authRoutes);
app.route("/api/me", meRoutes);
app.route("/api/w", syncRoutes);
