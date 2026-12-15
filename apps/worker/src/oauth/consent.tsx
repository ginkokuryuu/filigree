/** @jsxImportSource hono/jsx */
// The authorization endpoint (Task 3.9): our own consent page for MCP agents, rendered by the Worker because
// `/authorize` is served before the SPA (`assets.run_worker_first`). Not the library's beginConsent/approveConsent
// helpers: each consent would write and delete a KV entry. The form posts back to `/authorize?…`, rebuilt from the
// validated request, and the POST validates that request again (`parseAuthRequest`), so nothing the form carries
// but the user's choice (the workspace, Approve or Cancel) is trusted; `requireSameOrigin` guards the POST.
//
// The page follows DESIGN.md (the token values are repeated literally, as the sign-in refusal page in
// auth/oauth.ts does): the double neat-line, a small hairline card on the sheet, one water primary button.
// No script, no external resource; a strict CSP and no framing.
import { AuthorizationError, authorizationErrorRedirect, type AuthRequest, type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import { agentClientName } from "@filigree/domain";
import type { Context } from "hono";
import type { Env } from "../env";
import { sessionToken, validateSession, WORKSPACES_PER_USER_MAX, type ValidSession } from "../auth/session";
import { authorizeQuery, checkCarried, setCarryCookie, type CarriedRequest } from "./carry";
import { grantedScopes, SCOPE_MEANINGS, type AgentGrantMetadata, type AgentProps, type Scope } from "./grants";
import { limitText, takeOAuthCall } from "./limits";

type C = Context<{ Bindings: Env }>;
type Workspace = { id: string; name: string };

// ---- styles --------------------------------------------------------------------------------------------------

const FONT = '"Source Sans 3 Variable","Source Sans 3",system-ui,-apple-system,"Segoe UI",Roboto,sans-serif';
const MONO = 'ui-monospace,"SF Mono","Cascadia Mono","Segoe UI Mono",Menlo,Consolas,monospace';

/** DESIGN.md's tokens (apps/web/src/index.css), light then the night edition; keep in step with both. */
const CSS = `
:root{--sheet:#fafaf6;--card:#fff;--field:#fff;--ink:#1e1e1c;--ink-2:#686864;--ink-3:#85857f;--rule:rgb(30 30 28/.12);--water:#2b7bb9;--water-hover:#2b6a9b;--on-water:#fff;--water-text:#24699f;--hover:rgb(30 30 28/.04);--neat:rgb(30 30 28/.5);--urgent:#b0361f;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--sheet:#15181b;--card:#1c2024;--field:#15181b;--ink:#ecece6;--ink-2:#a3a6a4;--ink-3:#868a89;--rule:rgb(236 236 230/.12);--water:#5aa3db;--water-hover:#6fafe0;--on-water:#15181b;--water-text:#5aa3db;--hover:rgb(236 236 230/.04);--neat:rgb(236 236 230/.5);--urgent:#e0614a}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:var(--sheet);color:var(--ink);font:16px/1.5 ${FONT};-webkit-font-smoothing:antialiased;caret-color:var(--water)}
::selection{background:color-mix(in srgb,var(--water) 24%,transparent)}
.neat{height:4px;border-block:1px solid var(--neat);flex-shrink:0}
.page{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:16px;padding:32px 16px}
.app{margin:0;font-size:15px;font-weight:700;letter-spacing:.01em}
main{width:100%;max-width:26rem;background:var(--card);border:1px solid var(--rule);border-radius:3px}
.body{padding:24px}
h1{margin:0;font-size:19px;line-height:24px;font-weight:700;text-wrap:balance}
.to{margin:6px 0 0;font-size:14px;line-height:20px;color:var(--ink-2);overflow-wrap:anywhere}
code{font-family:${MONO};font-size:13px;color:var(--ink)}
.note{margin:8px 0 0;font-size:14px;line-height:20px;color:var(--ink-2)}
h2{margin:20px 0 6px;font-size:14px;line-height:20px;font-weight:600}
ul{margin:0;padding:0;list-style:none;border-top:1px solid var(--rule)}
li{display:grid;grid-template-columns:4.5rem 1fr;gap:12px;padding:8px 0;border-bottom:1px solid var(--rule);font-size:14px;line-height:20px}
li b{font-weight:600}li span{color:var(--ink-2)}
label{display:block;margin:20px 0 6px;font-size:14px;line-height:20px;font-weight:600}
select{display:block;width:100%;height:36px;padding:4px 10px;font:inherit;font-size:14px;color:var(--ink);background:var(--field);border:1px solid var(--ink-3);border-radius:3px}
select:focus-visible{outline:none;border-color:var(--water);box-shadow:0 0 0 1px var(--water)}
.actions{display:flex;justify-content:flex-end;gap:8px;margin-top:24px}
button,.button{display:inline-flex;align-items:center;justify-content:center;height:36px;padding:0 14px;font:inherit;font-size:14px;font-weight:600;border-radius:3px;cursor:pointer;text-decoration:none;transition:background-color 160ms cubic-bezier(.22,1,.36,1)}
.primary{background:var(--water);color:var(--on-water);border:1px solid var(--water)}.primary:hover{background:var(--water-hover);border-color:var(--water-hover)}
.outline{background:var(--field);color:var(--ink);border:1px solid var(--rule)}.outline:hover{background:color-mix(in srgb,var(--ink) 5%,var(--field))}
button:active,.button:active{transform:translateY(1px)}
button:focus-visible,.button:focus-visible,a:focus-visible{outline:2px solid var(--water);outline-offset:2px}
a{color:var(--water-text);font-weight:600;text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:2px}
.who{margin:0;font-size:12px;line-height:16px;color:var(--ink-2)}
@media (pointer:coarse){button,.button,select{height:44px}}
@media (prefers-reduced-motion:reduce){*{transition:none!important}}
`;

// ---- page parts ----------------------------------------------------------------------------------------------

function Shell(props: { title: string; children: unknown; who?: string | undefined }) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="referrer" content="same-origin" />
        <title>{props.title}</title>
        <style dangerouslySetInnerHTML={{ __html: CSS }} />
      </head>
      <body>
        <div class="neat" />
        <div class="page">
          <p class="app">Filigree</p>
          <main>
            <div class="body">{props.children}</div>
          </main>
          {props.who !== undefined && <p class="who">Signed in as {props.who}</p>}
        </div>
      </body>
    </html>
  );
}

type ConsentProps = {
  action: string;
  clientName: string;
  redirectHost: string;
  loopback: boolean;
  scopes: Scope[];
  workspaces: Workspace[];
  who: string;
};

function ConsentPage(p: ConsentProps) {
  return (
    <Shell title={`Connect ${p.clientName} · Filigree`} who={p.who}>
      <h1>{p.clientName} wants to access your Filigree workspace</h1>
      <p class="to">
        Access goes to <code>{p.redirectHost}</code>
      </p>
      {p.loopback && <p class="note">That is an app on this computer. Continue only if you just started connecting from it.</p>}
      <h2>It will be able to</h2>
      <ul>
        {p.scopes.map((s) => (
          <li>
            <b>{SCOPE_MEANINGS[s].title}</b>
            <span>{SCOPE_MEANINGS[s].meaning}</span>
          </li>
        ))}
      </ul>
      <p class="note">What it can do also depends on your role in the workspace you choose: a viewer's agent can only read.</p>
      <form method="post" action={p.action}>
        {p.workspaces.length > 0 ? (
          <>
            <label for="workspace">Workspace</label>
            <select id="workspace" name="workspace" required>
              {p.workspaces.map((w, i) => (
                <option value={w.id} selected={i === 0}>
                  {w.name}
                </option>
              ))}
            </select>
          </>
        ) : (
          <p class="note">You are not in a workspace yet. Create one in Filigree, then connect the agent again.</p>
        )}
        <div class="actions">
          <button class="button outline" type="submit" name="decision" value="cancel" formnovalidate>
            Cancel
          </button>
          {p.workspaces.length > 0 && (
            <button class="button primary" type="submit" name="decision" value="approve">
              Approve
            </button>
          )}
        </div>
      </form>
    </Shell>
  );
}

function ProblemPage(p: { heading: string; message: string }) {
  return (
    <Shell title="Can't connect the agent · Filigree">
      <h1>{p.heading}</h1>
      <p class="note">{p.message}</p>
      <p class="note">
        <a href="/">Go to Filigree</a>
      </p>
    </Shell>
  );
}

const doctype = (node: unknown) => `<!doctype html>${String(node)}`;

/** An origin safe to name in a CSP header (the client's registered callback): scheme, host and port only. */
const CSP_ORIGIN = /^https?:\/\/[A-Za-z0-9.\-[\]:]+$/;

/**
 * Headers on every /authorize page: no framing, no script or external resource, the form posting only here, and
 * (on the consent page) the approval's redirect allowed to reach the client's callback, which Chromium checks
 * against `form-action` after a form post. Never cached. Referrer `same-origin`: the URL holds the agent's state, so no
 * other site gets it, while the form's POST keeps its `Origin` (`no-referrer` makes it `null`, which `requireSameOrigin`
 * refuses).
 */
function pageHeaders(c: C, redirectUri?: string): void {
  let formAction = "'self'";
  if (redirectUri !== undefined) {
    const origin = new URL(redirectUri).origin;
    if (CSP_ORIGIN.test(origin)) formAction += ` ${origin}`;
  }
  c.header("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; frame-ancestors 'none'; base-uri 'none'`);
  c.header("x-frame-options", "DENY");
  c.header("cache-control", "no-store");
  c.header("referrer-policy", "same-origin");
  c.header("x-content-type-options", "nosniff");
}

function problem(c: C, status: 400 | 401 | 403 | 404 | 429 | 503, heading: string, message: string): Response {
  pageHeaders(c);
  return c.html(doctype(<ProblemPage heading={heading} message={message} />), status);
}

// ---- the request ---------------------------------------------------------------------------------------------

type Parsed = { request: AuthRequest; carried: CarriedRequest } | { error: string };

/**
 * The library's validation (a known client, a registered redirect URI, the code flow, the resource), then ours:
 * S256 PKCE is required of every client, confidential ones included, and each field must be in a shape that
 * can be carried through sign-in. Errors are shown on our page, never redirected to the client.
 */
async function parse(helpers: OAuthHelpers, raw: Request): Promise<Parsed> {
  let request: AuthRequest;
  try {
    request = await helpers.parseAuthRequest(raw);
  } catch (e) {
    if (e instanceof AuthorizationError) return { error: e.description };
    throw e;
  }
  if (!request.codeChallenge || request.codeChallengeMethod !== "S256") {
    return { error: "The agent must sign in with PKCE (code_challenge_method S256). Update the agent and try again." };
  }
  const carried = checkCarried(request);
  if (carried === null) return { error: "The agent's sign-in request is malformed." };
  return { request, carried };
}

const refuseRequest = (c: C, message: string) => problem(c, 400, "This agent can't connect", message);

async function session(c: C): Promise<ValidSession | null> {
  const token = sessionToken(c);
  return token ? validateSession(c.env.DB, token) : null;
}

/** The user's workspaces by name, as `GET /api/me` lists them. */
async function workspacesOf(db: D1Database, userId: string): Promise<Workspace[]> {
  const { results } = await db
    .prepare("SELECT w.id, w.name FROM workspace_memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.name, w.id LIMIT ?")
    .bind(userId, WORKSPACES_PER_USER_MAX)
    .all<Workspace>();
  return results;
}

// ---- routes --------------------------------------------------------------------------------------------------

/**
 * `GET /authorize`. Without a session the validated request is carried in a 10-minute cookie through sign-in
 * (`/sign-in?next=authorize`, oauth/carry.ts); with one, the consent page.
 */
export async function authorizeGet(c: C): Promise<Response> {
  const helpers = c.env.OAUTH_PROVIDER;
  if (!helpers) return c.notFound();
  const parsed = await parse(helpers, c.req.raw);
  if ("error" in parsed) return refuseRequest(c, parsed.error);
  const { request, carried } = parsed;

  const signedIn = await session(c);
  if (signedIn === null) {
    if (!setCarryCookie(c, carried)) return refuseRequest(c, "The agent's sign-in request is too long to carry through sign-in.");
    c.header("cache-control", "no-store");
    return c.redirect("/sign-in?next=authorize", 302);
  }

  const [consent, workspaces] = await Promise.all([helpers.describeConsent(request), workspacesOf(c.env.DB, signedIn.user.id)]);
  pageHeaders(c, request.redirectUri);
  return c.html(
    doctype(
      <ConsentPage
        action={`/authorize?${authorizeQuery(carried)}`}
        clientName={agentClientName(consent.clientName === request.clientId ? undefined : consent.clientName)}
        redirectHost={consent.redirectHost}
        loopback={consent.redirectIsLoopback}
        scopes={grantedScopes(request.scope)}
        workspaces={workspaces}
        who={signedIn.user.email}
      />,
    ),
  );
}

/**
 * `POST /authorize` (behind `requireSameOrigin`, mounted in app.ts): Cancel sends the agent `access_denied`;
 * Approve, for a workspace the user is in, completes the authorization with the agent's props and sends the agent
 * its code. Re-approving a client replaces the user's older grants for it (`revokeExistingGrants`, the default).
 */
export async function authorizePost(c: C): Promise<Response> {
  const helpers = c.env.OAUTH_PROVIDER;
  if (!helpers) return c.notFound();
  const signedIn = await session(c);
  if (signedIn === null) return problem(c, 401, "You are signed out", "Sign in to Filigree, then connect the agent again.");
  const parsed = await parse(helpers, c.req.raw);
  if ("error" in parsed) return refuseRequest(c, parsed.error);
  const { request } = parsed;

  const form = await c.req.parseBody();
  c.header("cache-control", "no-store");
  c.header("referrer-policy", "same-origin");
  if (form.decision !== "approve") return c.redirect(authorizationErrorRedirect(request, "access_denied"), 302);

  const userId = signedIn.user.id;
  const workspaceId = typeof form.workspace === "string" ? form.workspace : "";
  const member = await c.env.DB.prepare("SELECT 1 AS ok FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?")
    .bind(workspaceId, userId)
    .first<{ ok: number }>();
  if (member === null) return problem(c, 403, "That workspace isn't yours", "Choose one of your own workspaces and try again.");
  // An approval spends a KV list and a write or more: held per user per day (final review A-I4), before anything is written.
  const verdict = await takeOAuthCall(c.env, "authorize", userId);
  if (verdict === "limited") return problem(c, 429, "Too many approvals today", `You can approve agents at most ${limitText("authorize")}. Try again tomorrow.`);
  if (verdict === "unavailable") return problem(c, 503, "Can't connect the agent right now", "Try again in a minute.");

  const client = await helpers.lookupClient(request.clientId);
  const clientName = agentClientName(client?.clientName);
  const scopes = grantedScopes(request.scope);
  const props: AgentProps = { userId, workspaceId, scopes, clientName };
  const metadata: AgentGrantMetadata = { workspaceId, clientName };
  const { redirectTo } = await helpers.completeAuthorization({ request, userId, scope: scopes, props, metadata });
  return c.redirect(redirectTo, 302);
}
