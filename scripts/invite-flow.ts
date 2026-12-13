// The invite flow the measuring scripts drive (load-staging.ts once per CI run, measure-invite.ts by hand): the
// owner creates a single-use viewer link, the invitee accepts it, the owner removes the invitee again.
//
// An invite token is a credential: it joins the workspace, and through the OAuth bypass it lets an outsider sign
// up past the allowlist. So nothing this flow reports carries one: every message goes through `redactTokens`,
// and paths are reported with the token replaced. And on any failure after the link was created it revokes the
// link (`DELETE /api/w/:workspaceId/invites/:inviteId`) before it reports, so a failed run never leaves a live
// token behind; if that revocation fails too, the message says so (the link then stays open until it expires).

/** An invite token as the link carries it (32 random bytes, base64url). */
export const INVITE_TOKEN = /^[A-Za-z0-9_-]{43}$/;

/**
 * `text` with every run of 43 token-alphabet characters (an invite or session token, 32 bytes base64url)
 * replaced by `<redacted>`. Shorter ids, such as UUIDs, are left alone.
 */
export const redactTokens = (text: string): string => text.replace(/[A-Za-z0-9_-]{43,}/g, "<redacted>");

export type Step = "create" | "accept" | "remove";

/** One request to the Worker as the given session; returns whatever the Worker answered, never fails itself. */
export type Send = (method: "POST" | "DELETE", path: string, init: { token: string; body?: unknown }) => Promise<Response>;

export type InviteFlowOptions = {
  send: Send;
  workspaceId: string;
  /** The owner's session token (creates the link, removes the invitee, revokes the link). */
  ownerToken: string;
  inviteeToken: string;
  inviteeId: string;
  /** Wraps each step's request (counting it, timing it, pausing before it). Default: runs it. */
  around?: (step: Step, run: () => Promise<Response>) => Promise<Response>;
};

export type InviteFlowResult = { ok: true } | { ok: false; message: string };

/** At most this much of an answer's body goes into a message, after redaction. */
const BODY_MAX = 300;

async function describe(what: string, res: Response): Promise<string> {
  const body = await res.text().catch(() => "");
  return `${what} → ${res.status} ${redactTokens(body).slice(0, BODY_MAX)}`;
}

const thrown = (what: string, e: unknown): string => `${what} threw: ${redactTokens(e instanceof Error ? e.message : String(e))}`;

/** Runs the flow once. On a failure, the message holds no token, and the link (if created) was revoked first. */
export async function inviteFlow(o: InviteFlowOptions): Promise<InviteFlowResult> {
  const around = o.around ?? ((_step, run) => run());
  const createWhat = "POST /api/w/:workspaceId/invites";
  let created: Response;
  try {
    created = await around("create", () => o.send("POST", `/api/w/${o.workspaceId}/invites`, { token: o.ownerToken, body: { role: "viewer", maxUses: 1 } }));
  } catch (e) {
    return { ok: false, message: thrown(createWhat, e) };
  }
  if (!created.ok) return { ok: false, message: await describe(createWhat, created) };
  const link = (await created.json().catch(() => null)) as { url?: unknown; id?: unknown } | null;
  const id = typeof link?.id === "string" ? link.id : null;

  /** Revokes the link, then gives the failure message (noting a revocation that failed). */
  const failed = async (message: string): Promise<InviteFlowResult> => {
    if (id === null) return { ok: false, message: `${message}; the link's id is unknown, so it could not be revoked (it stays open until it expires)` };
    const revokeWhat = "DELETE /api/w/:workspaceId/invites/:inviteId";
    try {
      const res = await o.send("DELETE", `/api/w/${o.workspaceId}/invites/${encodeURIComponent(id)}`, { token: o.ownerToken });
      if (res.ok) {
        await res.body?.cancel();
        return { ok: false, message: `${message}; the link was revoked` };
      }
      return { ok: false, message: `${message}; revoking it failed (${await describe(revokeWhat, res)}), so it stays open until it expires` };
    } catch (e) {
      return { ok: false, message: `${message}; revoking it failed (${thrown(revokeWhat, e)}), so it stays open until it expires` };
    }
  };

  const url = typeof link?.url === "string" ? link.url : "";
  const token = URL.canParse(url) ? (new URL(url).pathname.split("/").pop() ?? "") : "";
  if (id === null || !INVITE_TOKEN.test(token)) return failed(`${createWhat} answered without a link id or an invite token`);

  const acceptWhat = "POST /api/invites/<redacted>/accept";
  try {
    const accepted = await around("accept", () => o.send("POST", `/api/invites/${token}/accept`, { token: o.inviteeToken }));
    if (!accepted.ok) return failed(await describe(acceptWhat, accepted));
    const joined = (await accepted.json().catch(() => null)) as { workspaceId?: unknown } | null;
    if (joined?.workspaceId !== o.workspaceId) return failed(`${acceptWhat} did not join workspace ${o.workspaceId}`);
  } catch (e) {
    return failed(thrown(acceptWhat, e));
  }

  const removeWhat = "DELETE /api/w/:workspaceId/members/:userId";
  try {
    const removed = await around("remove", () => o.send("DELETE", `/api/w/${o.workspaceId}/members/${o.inviteeId}`, { token: o.ownerToken }));
    if (!removed.ok) return failed(await describe(removeWhat, removed));
    await removed.body?.cancel();
  } catch (e) {
    return failed(thrown(removeWhat, e));
  }
  return { ok: true };
}
