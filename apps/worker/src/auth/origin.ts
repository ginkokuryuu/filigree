// CSRF guard for /api/*. Not hono/csrf: that checks only form-type or bodyless requests, so it lets a JSON
// POST through. Here every request other than GET and HEAD must carry an Origin equal to the request's own
// origin; a missing Origin is refused too.
import type { MiddlewareHandler } from "hono";

export const requireSameOrigin: MiddlewareHandler = async (c, next) => {
  const method = c.req.method;
  if (method !== "GET" && method !== "HEAD") {
    const origin = c.req.header("origin");
    if (!origin || origin !== new URL(c.req.url).origin) return c.json({ error: "forbidden_origin" }, 403);
  }
  await next();
};
