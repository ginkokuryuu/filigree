// `/w/:slug/settings/agents`: the coding agents the user has signed in over OAuth (Task 3.9) and that act through
// MCP at `/mcp` (Task 3.10), from `GET /api/agents`, with a Revoke each. It reads once per visit, after the page is
// shown, and never polls: each read is a KV list (1,000 a day on the Free plan), and a revoke costs about 3 KV
// deletes. KV is eventually consistent, so a revoked row says it may take up to a minute.
import { observer } from "mobx-react-lite";
import { useCallback, useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { effectiveScopes } from "@/lib/agents";
import { me } from "@/lib/session";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-runtime";
import { SettingsSection } from "./settings";

/** A grant as `GET /api/agents` lists it. */
interface Grant {
  id: string;
  clientId: string;
  clientName: string | null;
  redirectHosts: string[];
  workspaceId: string | null;
  scopes: string[];
  /** Whether the user is still in the grant's workspace (from D1). */
  member: boolean;
  createdAt: number;
}

const nameOf = (g: Grant) => g.clientName ?? "Unnamed agent";

export const AgentsPage = observer(function AgentsPage() {
  const { workspace, store, user } = useWorkspace();
  const heading = useId();
  const [grants, setGrants] = useState<Grant[] | "error" | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const [revoked, setRevoked] = useState<ReadonlySet<string>>(new Set());
  const [revoking, setRevoking] = useState<Grant | null>(null);

  const load = useCallback(async (after: string | null) => {
    try {
      const res = await fetch(after === null ? "/api/agents" : `/api/agents?cursor=${encodeURIComponent(after)}`);
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { agents: Grant[]; cursor: string | null };
      setGrants((prev) => (after === null || prev === null || prev === "error" ? body.agents : [...prev, ...body.agents]));
      setCursor(body.cursor);
    } catch {
      if (after === null) setGrants("error");
      else toast.error("More agents couldn't load. Try again in a moment.");
    } finally {
      setMore(false);
    }
  }, []);
  // Once per visit: not on a timer, not on focus.
  useEffect(() => void load(null), [load]);

  const session = me();
  const workspaces = typeof session === "object" && session !== null ? session.workspaces : [];
  const workspaceName = (id: string | null) =>
    id === null ? "No workspace" : id === workspace.id ? workspace.name : (workspaces.find((w) => w.id === id)?.name ?? "Another workspace");
  // Roles live in each workspace's own object and only the open workspace's members are in the local store, so a
  // grant for another workspace is shown with its scopes and no role (the server says only whether you are still in it).
  const roleIn = (id: string | null) => (id === workspace.id ? store.members.get(user.id)?.role : undefined);

  return (
    <SettingsSection
      labelledBy={heading}
      title="Connected agents"
      description="Coding agents you have signed in to Filigree. Each acts as you, within the scopes you approved and your role. Connecting the same agent again replaces its older connection, even one for another workspace."
    >
      {grants === "error" ? (
        <p className="text-sm text-ink-2">The connected agents couldn't load. Reload the page to try again.</p>
      ) : grants === null ? (
        <div aria-busy className="h-12" />
      ) : grants.length === 0 ? (
        <p className="max-w-prose text-sm text-ink-2">
          No agents are connected. A connected agent is a coding tool, such as Claude Code, that reads and edits your issues over
          MCP. Agents connect by signing in from the agent: add <code className="font-mono text-ink">{`${window.location.origin}/mcp`}</code>{" "}
          as an MCP server there, then approve it here.
        </p>
      ) : (
        <ul aria-labelledby={heading} className="flex flex-col border-y">
          {grants.map((g) => {
            const gone = revoked.has(g.id);
            return (
              <li key={g.id} className="flex min-h-12 items-start gap-3 border-b py-2.5 last:border-b-0">
                <span className={cn("flex min-w-0 flex-1 flex-col gap-0.5", gone && "text-ink-2")}>
                  <span className="truncate text-sm font-semibold">
                    {nameOf(g)}
                    {g.redirectHosts.length > 0 && (
                      <span className="font-mono text-xs font-normal text-ink-2"> · {g.redirectHosts.join(", ")}</span>
                    )}
                  </span>
                  <span className="text-sm text-ink-2">
                    {workspaceName(g.workspaceId)}
                    {" · "}
                    {!g.member ? (
                      "No access (you are no longer a member)"
                    ) : (
                      <>
                        {effectiveScopes(g.scopes, roleIn(g.workspaceId)).map((s, i) => (
                          // Ink 2 like the line, never ink 3 (symbols only, under 4.5:1): the note says "not allowed".
                          <span key={s.scope}>
                            {i > 0 && ", "}
                            {s.label}
                            {s.note !== null && ` (${s.note})`}
                          </span>
                        ))}
                        {g.workspaceId !== workspace.id && " (what it can do depends on your role there)"}
                      </>
                    )}
                  </span>
                </span>
                {gone ? (
                  <span role="status" className="py-1 text-sm text-ink-2">
                    Revoked; may take up to a minute
                  </span>
                ) : (
                  <Button variant="ghost" size="sm" onClick={() => setRevoking(g)} aria-label={`Revoke ${nameOf(g)}`}>
                    Revoke
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {cursor !== null && (
        <Button
          variant="outline"
          className="self-start"
          disabled={more}
          onClick={() => {
            setMore(true);
            void load(cursor);
          }}
        >
          {more ? "Loading…" : "Show more"}
        </Button>
      )}
      <Dialog open={revoking !== null} onOpenChange={(o) => !o && setRevoking(null)}>
        {revoking !== null && (
          <RevokeDialog
            grant={revoking}
            onDone={(id) => {
              if (id !== null) setRevoked((prev) => new Set(prev).add(id));
              setRevoking(null);
            }}
          />
        )}
      </Dialog>
    </SettingsSection>
  );
});

function RevokeDialog({ grant, onDone }: { grant: Grant; onDone: (revokedId: string | null) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const revoke = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/agents/${encodeURIComponent(grant.id)}`, { method: "DELETE" });
      // 404: already gone (revoked elsewhere, or replaced by a newer approval).
      if (res.ok || res.status === 404) {
        onDone(grant.id);
        return;
      }
      setError("The agent couldn't be revoked. Try again in a moment.");
    } catch {
      setError("Filigree can't reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogContent className="gap-0 p-0 sm:max-w-md">
      <div className="flex flex-col gap-2 px-5 pt-5 pb-4">
        <DialogTitle className="text-lg font-bold">Revoke agent</DialogTitle>
        <DialogDescription className="text-sm text-ink">
          Revoke {nameOf(grant)}? It stops working and has to be approved again to reconnect. It can take up to a minute to take
          effect everywhere.
        </DialogDescription>
      </div>
      <DialogFooter className="items-center border-t px-5 py-3 sm:justify-between">
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => onDone(null)}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void revoke()}>
            {busy ? "Revoking…" : "Revoke agent"}
          </Button>
        </div>
      </DialogFooter>
    </DialogContent>
  );
}
