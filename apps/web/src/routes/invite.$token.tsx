// `/invite/:token` (UI layout spec §7): the workspace, who invited you and the role, from
// `GET /api/invites/:token` (no session needed). Signed out: one button per sign-in provider, each
// starting sign-in with the invite, so the callback can admit a sign-up past the allowlist and brings
// the user back here. Signed in: "Join workspace". The app joins only on that click, never on page
// load, so a link alone can never make a signed-in user join.
import type { Role } from "@filigree/domain";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { observer } from "mobx-react-lite";
import { useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { displayName, me } from "@/lib/session";
import { loadMe, signOut } from "@/lib/workspace-runtime";
import { withArticle } from "@/lib/roles";

type Provider = "google" | "github";
const LABELS: Record<Provider, string> = { google: "Continue with Google", github: "Continue with GitHub" };

type InviteStatus = "valid" | "expired" | "used_up" | "revoked";
interface Invite {
  workspaceName: string;
  /** The inviter's display name; null when they have none (their email is never sent). */
  inviterName: string | null;
  role: Exclude<Role, "owner">;
  status: InviteStatus;
}

/** `undefined` while loading; `"not_found"` for a link that names no invite; `"error"` when the server could not be reached. */
type InviteState = Invite | "not_found" | "error" | undefined;

function useInvite(token: string): [InviteState, () => void] {
  const [state, setState] = useState<InviteState>(undefined);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setState(undefined);
    fetch(`/api/invites/${encodeURIComponent(token)}`)
      .then(async (res) => {
        if (res.status === 404) return "not_found" as const;
        if (!res.ok) return "error" as const;
        return (await res.json()) as Invite;
      })
      .catch(() => "error" as const)
      .then((next) => live && setState(next));
    return () => {
      live = false;
    };
  }, [token, attempt]);
  return [state, () => setAttempt((n) => n + 1)];
}

function useProviders(): Provider[] | "error" | null {
  const [providers, setProviders] = useState<Provider[] | "error" | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/api/auth/providers")
      .then((r) => (r.ok ? (r.json() as Promise<{ providers: Provider[] }>) : Promise.reject(new Error(String(r.status)))))
      .then(
        (body) => live && setProviders(body.providers.filter((p) => p in LABELS)),
        () => live && setProviders("error"),
      );
    return () => {
      live = false;
    };
  }, []);
  return providers;
}

/** The sign-in page's frame: the neat-line, then one centred hairline card. */
function Card({ busy = false, children }: { busy?: boolean; children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col bg-background">
      <div aria-hidden className="neat-line shrink-0" />
      <div className="grid flex-1 place-items-center p-4">
        <main aria-busy={busy} className="flex min-h-60 w-full max-w-sm flex-col gap-6 rounded-md border bg-card p-8 text-card-foreground">
          {children}
        </main>
      </div>
    </div>
  );
}

const STATUS_TITLE: Record<Exclude<InviteStatus, "valid">, string> = {
  expired: "This invite has expired",
  used_up: "This invite has been used up",
  revoked: "This invite was withdrawn",
};

export const InvitePage = observer(function InvitePage() {
  const { token } = useParams({ from: "/invite/$token" });
  const navigate = useNavigate();
  const [invite, retry] = useInvite(token);
  const providers = useProviders();
  const [joining, setJoining] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [statusAfterJoin, setStatusAfterJoin] = useState<InviteStatus | null>(null);
  useEffect(() => void loadMe(), []);
  const session = me();

  if (invite === undefined) return <Card busy>{null}</Card>;
  if (invite === "error") {
    return (
      <Card>
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-bold">Filigree can't reach the server</h1>
          <p className="text-sm text-ink-2">Check your connection, then try again.</p>
        </div>
        <Button variant="outline" className="self-start" onClick={retry}>
          Try again
        </Button>
      </Card>
    );
  }
  if (invite === "not_found") {
    return (
      <Card>
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-bold">This invite link doesn't work</h1>
          <p className="text-sm text-ink-2">Check that you copied the whole link, or ask whoever sent it for a new one.</p>
        </div>
      </Card>
    );
  }

  const status = statusAfterJoin ?? invite.status;
  const signedIn = typeof session === "object" && session !== null ? session : null;

  if (status !== "valid") {
    return (
      <Card>
        <div className="flex flex-col gap-2">
          <h1 className="text-xl font-bold">{STATUS_TITLE[status]}</h1>
          <p className="text-sm text-ink-2">
            {invite.inviterName === null
              ? `Ask whoever sent it for a new link to ${invite.workspaceName}.`
              : `Ask ${invite.inviterName} for a new link to ${invite.workspaceName}.`}
          </p>
        </div>
        {signedIn !== null && (
          <Link to="/" className="self-start text-sm font-semibold text-water-text underline-offset-2 hover:underline">
            Your workspaces
          </Link>
        )}
      </Card>
    );
  }

  const join = async () => {
    setJoining(true);
    setJoinError(null);
    try {
      const res = await fetch(`/api/invites/${encodeURIComponent(token)}/accept`, { method: "POST" });
      if (res.ok) {
        const { slug } = (await res.json()) as { workspaceId: string; slug: string };
        await loadMe(true);
        await navigate({ to: "/w/$slug/issues", params: { slug } });
        return;
      }
      if (res.status === 410) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        const error = body?.error;
        setStatusAfterJoin(error === "used_up" || error === "revoked" ? error : "expired");
      } else if (res.status === 401) {
        await loadMe(true); // the session ended: the sign-in buttons show
      } else {
        setJoinError("You couldn't join just now. Try again in a moment.");
      }
    } catch {
      setJoinError("Filigree can't reach the server. Check your connection and try again.");
    } finally {
      setJoining(false);
    }
  };

  return (
    <Card>
      <div className="flex flex-col gap-2">
        <h1 className="text-xl font-bold text-balance">Join {invite.workspaceName}</h1>
        <p className="text-sm text-ink-2">
          {invite.inviterName === null
            ? `You've been invited to join as ${withArticle(invite.role)}.`
            : `${invite.inviterName} invited you to join as ${withArticle(invite.role)}.`}
        </p>
      </div>
      {session === undefined ? (
        <div aria-busy className="min-h-20" />
      ) : signedIn !== null ? (
        <div className="flex flex-col gap-3">
          <Button size="lg" className="w-full" disabled={joining} onClick={() => void join()}>
            {joining ? "Joining…" : "Join workspace"}
          </Button>
          {joinError !== null && (
            <p role="alert" className="text-sm text-destructive">
              {joinError}
            </p>
          )}
          <p className="text-xs text-ink-2">
            Signed in as {displayName(signedIn.user)}.{" "}
            <button
              type="button"
              className="font-semibold text-water-text underline-offset-2 outline-none hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              onClick={() => void signOut()}
            >
              Not you?
            </button>
          </p>
        </div>
      ) : (
        <div className="flex min-h-20 flex-col gap-2">
          <p className="text-sm">Sign in to join.</p>
          {providers === "error" && (
            <p role="alert" className="text-sm text-ink-2">
              Sign-in options couldn't load. Reload the page to try again.
            </p>
          )}
          {Array.isArray(providers) && providers.length === 0 && (
            <p className="text-sm text-ink-2">No sign-in provider is set up on this server yet.</p>
          )}
          {Array.isArray(providers) &&
            providers.map((p) => (
              <Button key={p} variant="outline" size="lg" className="w-full" asChild>
                <a href={`/api/auth/${p}?invite=${encodeURIComponent(token)}`}>{LABELS[p]}</a>
              </Button>
            ))}
        </div>
      )}
    </Card>
  );
});
