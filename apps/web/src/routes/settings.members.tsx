// `/w/:slug/settings/members` (owners and admins): an invite link with a role and a use limit, the open
// links with a revoke action, then the member list with each member's role and a remove action. Role changes are workspace transactions
// (`member.setRole`); a removal goes through `DELETE /api/w/:id/members/:userId`, never the socket.
import { can, type Member, type Role } from "@filigree/domain";
import { Check, ChevronDown, Copy, UserMinus } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { MemberAvatar } from "@/components/member-avatar";
import { Field } from "@/components/shell/project-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { ROLE_NAME, withArticle } from "@/lib/roles";
import { formatFullDate, formatShortDate } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-runtime";
import { ManagersOnly, SettingsSection } from "./settings";

const ROLE_HINT: Record<Role, string> = {
  owner: "Everything, including making and removing owners.",
  admin: "Manages members, projects and labels.",
  member: "Creates and edits issues and comments.",
  viewer: "Reads issues and comments.",
};
const ROLE_ORDER: Role[] = ["owner", "admin", "member", "viewer"];
const INVITE_ROLES: Exclude<Role, "owner">[] = ["member", "admin", "viewer"];

/** Owners first, then by role, then by name. */
const byRoleThenName = (a: Member, b: Member) =>
  ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role) || a.name.localeCompare(b.name);

export const MembersPage = observer(function MembersPage() {
  const { store, user } = useWorkspace();
  const role = store.members.get(user.id)?.role;
  if (role === undefined || !can(role, "member.manage")) return <ManagersOnly what="members" />;
  return <ManageMembers actorRole={role} />;
});

function ManageMembers({ actorRole }: { actorRole: Role }) {
  // A removal revokes links (the member's own, and by default every open one): the open links load again.
  const [linksVersion, setLinksVersion] = useState(0);
  return (
    <div className="flex flex-col gap-10">
      <InviteSection linksVersion={linksVersion} />
      <MemberList actorRole={actorRole} onRemoved={() => setLinksVersion((v) => v + 1)} />
    </div>
  );
}

/** An open invite link as `GET /api/w/:id/invites` lists it. */
interface InviteLink {
  id: string;
  role: Exclude<Role, "owner">;
  createdById: string;
  createdByName: string | null;
  createdAt: number;
  expiresAt: number;
  usedCount: number;
  maxUses: number | null;
}

function InviteSection({ linksVersion }: { linksVersion: number }) {
  const { workspace } = useWorkspace();
  const heading = useId();
  const [role, setRole] = useState<Exclude<Role, "owner">>("member");
  const [maxUses, setMaxUses] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [link, setLink] = useState<{ url: string; role: Exclude<Role, "owner"> } | null>(null);
  const [copied, setCopied] = useState(false);
  const [links, setLinks] = useState<InviteLink[] | "error" | null>(null);

  const reload = useCallback(async () => {
    try {
      const res = await fetch(`/api/w/${encodeURIComponent(workspace.id)}/invites`);
      setLinks(res.ok ? ((await res.json()) as { invites: InviteLink[] }).invites : "error");
    } catch {
      setLinks("error");
    }
  }, [workspace.id]);
  useEffect(() => void reload(), [reload, linksVersion]);

  const revoke = async (invite: InviteLink) => {
    try {
      const res = await fetch(`/api/w/${encodeURIComponent(workspace.id)}/invites/${encodeURIComponent(invite.id)}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) {
        toast.error("The link couldn't be revoked. Try again in a moment.");
        return;
      }
      toast(`Revoked the ${ROLE_NAME[invite.role].toLowerCase()} link. It no longer lets anyone join.`);
    } catch {
      toast.error("Filigree can't reach the server. Check your connection and try again.");
      return;
    }
    void reload();
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = maxUses.trim();
    const uses = trimmed === "" ? undefined : Number(trimmed);
    if (uses !== undefined && (!Number.isInteger(uses) || uses < 1 || uses > 1000)) {
      setError("A whole number from 1 to 1000, or empty for no limit.");
      return;
    }
    setError(undefined);
    setBusy(true);
    try {
      const res = await fetch(`/api/w/${encodeURIComponent(workspace.id)}/invites`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(uses === undefined ? { role } : { role, maxUses: uses }),
      });
      if (!res.ok) {
        toast.error(res.status === 403 ? "Only owners and admins create invite links" : "The invite link couldn't be created");
        return;
      }
      setLink({ url: ((await res.json()) as { url: string }).url, role });
      setCopied(false);
      void reload();
    } catch {
      toast.error("Filigree can't reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (link === null) return;
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(true);
    } catch {
      toast.error("The link couldn't be copied. Select it and copy it by hand.");
    }
  };

  return (
    <SettingsSection
      labelledBy={heading}
      title="Invite link"
      description="Anyone who opens the link can join with the role you pick. Links expire after 7 days."
    >
      <form onSubmit={(e) => void create(e)} noValidate className="flex flex-wrap items-end gap-3">
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-semibold" id={`${heading}-role`}>
            Role
          </span>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" aria-labelledby={`${heading}-role ${heading}-role-value`} className="w-32 justify-between">
                <span id={`${heading}-role-value`}>{ROLE_NAME[role]}</span>
                <ChevronDown aria-hidden className="text-ink-2" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-72">
              <DropdownMenuRadioGroup value={role} onValueChange={(v) => setRole(v as Exclude<Role, "owner">)}>
                {INVITE_ROLES.map((r) => (
                  <DropdownMenuRadioItem key={r} value={r} className="items-start">
                    <span className="flex flex-col">
                      <span>{ROLE_NAME[r]}</span>
                      <span className="text-xs text-ink-2">{ROLE_HINT[r]}</span>
                    </span>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <Field label="Uses" error={error} className="w-28">
          {(props) => (
            <Input
              {...props}
              inputMode="numeric"
              placeholder="No limit"
              value={maxUses}
              onChange={(e) => setMaxUses(e.target.value.replace(/[^0-9]/g, ""))}
              className="tabular-nums"
            />
          )}
        </Field>
        <Button type="submit" disabled={busy}>
          {busy ? "Creating…" : "Create link"}
        </Button>
      </form>
      {link !== null && (
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`${heading}-link`} className="text-sm font-semibold">
            New link
          </label>
          <div className="flex gap-2">
            <Input
              id={`${heading}-link`}
              readOnly
              value={link.url}
              onFocus={(e) => e.currentTarget.select()}
              className="min-w-0 flex-1 text-ink-2"
            />
            <Button type="button" variant="outline" onClick={() => void copy()}>
              {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
              {copied ? "Copied" : "Copy"}
            </Button>
          </div>
          <p className="text-xs text-ink-2" aria-live="polite">
            {copied ? "Copied. Send it to the people you're inviting." : `People who open it join as ${withArticle(link.role)}.`}
          </p>
        </div>
      )}
      <div className="flex flex-col gap-1.5">
        <h3 id={`${heading}-open`} className="text-sm font-semibold">
          Open links
        </h3>
        {links === "error" ? (
          <p className="text-sm text-ink-2">The open links couldn't load. Reload the page to try again.</p>
        ) : links === null ? (
          <div aria-busy className="h-10" />
        ) : links.length === 0 ? (
          <p className="text-sm text-ink-2">No open links. A link closes when it is revoked, used up or 7 days old.</p>
        ) : (
          <ul aria-labelledby={`${heading}-open`} className="flex flex-col border-y">
            {links.map((l) => (
              <li key={l.id} className="flex min-h-12 items-center gap-3 border-b py-1.5 last:border-b-0">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-sm font-semibold">
                    {ROLE_NAME[l.role]}
                    <span className="font-normal text-ink-2 tabular-nums">
                      {" "}
                      · {l.maxUses === null ? `${l.usedCount} used` : `${l.usedCount} of ${l.maxUses} used`}
                    </span>
                  </span>
                  <span className="truncate text-xs text-ink-2">
                    {l.createdByName === null ? "" : `By ${l.createdByName} · `}
                    <span title={formatFullDate(l.expiresAt)}>expires {formatShortDate(l.expiresAt)}</span>
                  </span>
                </span>
                <Button variant="ghost" size="sm" onClick={() => void revoke(l)} aria-label={`Revoke the ${ROLE_NAME[l.role].toLowerCase()} link made ${formatShortDate(l.createdAt)}`}>
                  Revoke
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </SettingsSection>
  );
}

const MemberList = observer(function MemberList({ actorRole, onRemoved }: { actorRole: Role; onRemoved: () => void }) {
  const { store, user, client, workspace } = useWorkspace();
  const heading = useId();
  const [removing, setRemoving] = useState<Member | null>(null);
  const members = [...store.members.values()].sort(byRoleThenName);
  const owners = members.filter((m) => m.role === "owner").length;

  const setRole = (m: Member, role: Role) => {
    if (role === m.role) return;
    try {
      client.mutate([{ kind: "member.setRole", userId: m.userId, role }]);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <SettingsSection labelledBy={heading} title="Members" description={`${members.length} in ${workspace.name}.`}>
      <ul className="flex flex-col border-y">
        {members.map((m) => {
          // Only an owner touches an owner; the last owner keeps the role.
          const manageable = actorRole === "owner" || m.role !== "owner";
          const lastOwner = m.role === "owner" && owners <= 1;
          const self = m.userId === user.id;
          return (
            <li key={m.userId} className="flex min-h-12 items-center gap-3 border-b py-1.5 last:border-b-0">
              <MemberAvatar name={m.name} image={m.image} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-semibold">
                  {m.name}
                  {self && <span className="font-normal text-ink-2"> (you)</span>}
                </span>
              </span>
              {manageable && !lastOwner ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="sm" aria-label={`Role of ${m.name}: ${ROLE_NAME[m.role]}`}>
                      {ROLE_NAME[m.role]}
                      <ChevronDown aria-hidden className="text-ink-2" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-72">
                    <DropdownMenuLabel>Role of {m.name}</DropdownMenuLabel>
                    <DropdownMenuRadioGroup value={m.role} onValueChange={(v) => setRole(m, v as Role)}>
                      {ROLE_ORDER.filter((r) => r !== "owner" || actorRole === "owner").map((r) => (
                        <DropdownMenuRadioItem key={r} value={r} className="items-start">
                          <span className="flex flex-col">
                            <span>{ROLE_NAME[r]}</span>
                            <span className="text-xs text-ink-2">{ROLE_HINT[r]}</span>
                          </span>
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : (
                <span className="px-2.5 text-sm text-ink-2" title={lastOwner ? "A workspace keeps at least one owner" : undefined}>
                  {ROLE_NAME[m.role]}
                </span>
              )}
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Remove ${m.name}`}
                title={lastOwner ? "A workspace keeps at least one owner" : `Remove ${m.name}`}
                disabled={!manageable || lastOwner}
                onClick={() => setRemoving(m)}
                className="text-ink-2 hover:text-urgent"
              >
                <UserMinus aria-hidden />
              </Button>
            </li>
          );
        })}
      </ul>
      <Dialog open={removing !== null} onOpenChange={(o) => !o && setRemoving(null)}>
        {removing !== null && (
          <RemoveDialog
            member={removing}
            onDone={(removed) => {
              setRemoving(null);
              if (removed) onRemoved();
            }}
          />
        )}
      </Dialog>
    </SettingsSection>
  );
});

function RemoveDialog({ member, onDone }: { member: Member; onDone: (removed: boolean) => void }) {
  const { workspace } = useWorkspace();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // On by default: another admin's open link would otherwise let them straight back in.
  const [revokeLinks, setRevokeLinks] = useState(true);
  const revokeId = useId();
  const revokeHint = useId();

  const remove = async () => {
    setBusy(true);
    setError(null);
    try {
      const url = `/api/w/${encodeURIComponent(workspace.id)}/members/${encodeURIComponent(member.userId)}${revokeLinks ? "" : "?invites=keep"}`;
      const res = await fetch(url, { method: "DELETE" });
      if (res.ok) {
        toast(revokeLinks ? `Removed ${member.name} from ${workspace.name} and revoked the open invite links` : `Removed ${member.name} from ${workspace.name}`);
        onDone(true);
        return;
      }
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      setError(
        res.status === 409
          ? "A workspace keeps at least one owner. Make someone else an owner first."
          : res.status === 403
            ? "You can't remove this member."
            : body?.error === "not_found"
              ? "They're no longer a member."
              : "The member couldn't be removed. Try again in a moment.",
      );
    } catch {
      setError("Filigree can't reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogContent className="gap-0 p-0 sm:max-w-md">
      <div className="flex flex-col gap-2 px-5 pt-5 pb-4">
        <DialogTitle className="text-lg font-bold">Remove member</DialogTitle>
        <DialogDescription className="text-sm text-ink">
          Remove {member.name} from {workspace.name}? They lose access at once, including to private projects. Their issues
          and comments stay.
        </DialogDescription>
        <div className="flex items-start gap-2.5 pt-2">
          <Checkbox
            id={revokeId}
            checked={revokeLinks}
            onClick={() => setRevokeLinks((on) => !on)}
            aria-describedby={revokeHint}
            className="mt-[3px]"
          />
          <span className="flex flex-col gap-0.5">
            <label htmlFor={revokeId} className="text-sm">
              Also revoke open invite links
            </label>
            <span id={revokeHint} className="text-xs text-ink-2">
              So they can't rejoin through a link someone else shared. Links they made are revoked either way.
            </span>
          </span>
        </div>
      </div>
      <DialogFooter className="items-center border-t px-5 py-3 sm:justify-between">
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
        <div className="flex gap-2">
          <Button variant="outline" onClick={() => onDone(false)}>
            Cancel
          </Button>
          <Button variant="destructive" disabled={busy} onClick={() => void remove()}>
            {busy ? "Removing…" : "Remove member"}
          </Button>
        </div>
      </DialogFooter>
    </DialogContent>
  );
}
