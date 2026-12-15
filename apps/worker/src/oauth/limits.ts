// Per-grant and per-user limits on the authenticated OAuth calls that spend the deployment's KV (final review A-I4,
// decision 0008): KV Free fails every further write (or list) of the UTC day once 1,000 are spent, which would stop every
// agent's refresh and every revoke. Counted in the quota object (`OAUTH_CALL_LIMITS`: 1 Durable Object request and 1 row
// per call), checked before the call spends anything, so a refusal writes no KV. When the count cannot be taken the call
// is refused too (503): failing open would leave KV unguarded exactly while something else is wrong.
import type { Env } from "../env";
import { OAUTH_CALL_LIMITS, type OAuthCallKind } from "../quota/object";
import { quotaStub } from "../quota/stub";

export type OAuthCallVerdict = "ok" | "limited" | "unavailable";

/** Counts one `kind` call by `subject` (a grant or a user). */
export async function takeOAuthCall(env: Env, kind: OAuthCallKind, subject: string): Promise<OAuthCallVerdict> {
  try {
    return (await quotaStub(env).oauthCall(kind, subject)) ? "ok" : "limited";
  } catch (e) {
    console.error(`filigree: the ${kind} limit could not be checked`, e);
    return "unavailable";
  }
}

/** The limit a refusal names, as "30 an hour" or "20 a day". */
export function limitText(kind: OAuthCallKind): string {
  const { limit, periodMs } = OAUTH_CALL_LIMITS[kind];
  return `${limit} ${periodMs === 3_600_000 ? "an hour" : "a day"}`;
}

/**
 * `POST /token` with a refresh token, before the library handles it (oauth/provider.ts): null to let it through, or the
 * refusal. Only a refresh of a grant that exists is counted, per grant: a malformed token or an unknown grant spends no
 * KV write in the library either (it refuses after the same read), and counting it would let made-up tokens spend the
 * quota object's rows. The refusal is the token endpoint's JSON error, `temporarily_unavailable`: the refresh token stays
 * good, so a client that waits can use it again (`invalid_grant` would tell it to drop it).
 */
export async function refreshRefusal(request: Request, env: Env): Promise<Response | null> {
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (request.method !== "POST" || type !== "application/x-www-form-urlencoded") return null;
  const form = new URLSearchParams(await request.clone().text());
  if (form.get("grant_type") !== "refresh_token") return null;
  const parts = (form.get("refresh_token") ?? "").split(":");
  if (parts.length !== 3) return null;
  const [userId, grantId] = parts as [string, string, string];
  // The grant's key in the library's storage schema (storage-schema.md: `grant:{userId}:{grantId}`).
  if ((await env.OAUTH_KV.get(`grant:${userId}:${grantId}`)) === null) return null;
  const verdict = await takeOAuthCall(env, "refresh", `${userId}:${grantId}`);
  if (verdict === "ok") return null;
  const limited = verdict === "limited";
  return Response.json(
    {
      error: "temporarily_unavailable",
      error_description: limited
        ? `This agent has refreshed its token too often (at most ${limitText("refresh")}). Try again later.`
        : "Token refresh is unavailable. Try again later.",
    },
    { status: limited ? 429 : 503, headers: { "cache-control": "no-store", "retry-after": limited ? "600" : "60" } },
  );
}
