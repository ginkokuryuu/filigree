// `/w/:slug/settings/projects` (owners and admins): every active project as a legend entry (swatch,
// key, name, visibility); opening one edits its name, key, visibility, colour and, for a private
// project, its members. A save is one workspace transaction (`project.update`, `project.setMembers`).
import { can, type LabelColor, type Project } from "@filigree/domain";
import type { Op } from "@filigree/sync";
import { ChevronDown, Plus } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useId, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { activeProjects } from "@/components/issues/create-issue-dialog";
import { MemberAvatar } from "@/components/member-avatar";
import { Field, keyProblem, ProjectColorPicker, useProjectDialog, VisibilityChoice } from "@/components/shell/project-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { projectSwatch, swatchColor } from "@/lib/legend";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import { ManagersOnly, SettingsSection } from "./settings";

export const ProjectsPage = observer(function ProjectsPage() {
  const { store, user } = useWorkspace();
  const projectDialog = useProjectDialog();
  const heading = useId();
  const [open, setOpen] = useState<string | null>(null);
  const role = store.members.get(user.id)?.role;
  if (role === undefined || !can(role, "project.manage")) return <ManagersOnly what="projects" />;
  const projects = activeProjects(store);

  return (
    <SettingsSection
      labelledBy={heading}
      title="Projects"
      description="Open a project to rename it, change its key, its visibility, its colour or its members."
      action={
        <Button variant="outline" size="sm" onClick={() => projectDialog.open()}>
          <Plus aria-hidden />
          New project
        </Button>
      }
    >
      <ul className="flex flex-col border-y">
        {projects.map((p) => {
          const expanded = open === p.id;
          const panel = `${heading}-${p.id}`;
          return (
            <li key={p.id} className="border-b last:border-b-0">
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={panel}
                onClick={() => setOpen(expanded ? null : p.id)}
                className="group/row flex h-row w-full items-center gap-3 px-2 text-left text-sm outline-none transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring aria-expanded:bg-selected pointer-coarse:h-touch"
              >
                <span aria-hidden className="size-2.5 shrink-0 rounded-[1px]" style={{ background: swatchColor(projectSwatch(p)) }} />
                <span className="w-key shrink-0 key-ref text-xs text-ink-2 group-hover/row:text-ink">{p.key}</span>
                <span className="min-w-0 flex-1 truncate font-semibold">{p.name}</span>
                <span className="text-xs text-ink-2">{p.visibility === "private" ? "Private" : "Workspace"}</span>
                <ChevronDown aria-hidden className={cn("size-4 text-ink-2 transition-transform", expanded && "rotate-180")} />
              </button>
              {expanded && (
                <div id={panel} className="border-t bg-group px-4 py-5">
                  <ProjectForm key={p.id} project={p} onDone={() => setOpen(null)} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </SettingsSection>
  );
});

interface Errors {
  name?: string;
  key?: string;
}

const ProjectForm = observer(function ProjectForm({ project, onDone }: { project: Project; onDone: () => void }) {
  const { store, client } = useWorkspace();
  const [name, setName] = useState(project.name);
  const [key, setKey] = useState(project.key);
  const [visibility, setVisibility] = useState(project.visibility);
  const [color, setColor] = useState<LabelColor>(projectSwatch(project));
  const currentMembers = [...store.projectMembers.values()].filter((m) => m.projectId === project.id).map((m) => m.userId);
  const [members, setMembers] = useState<ReadonlySet<string>>(() => new Set(currentMembers));
  const [errors, setErrors] = useState<Errors>({});

  // Owners and admins see every project, so only members and viewers are listed.
  const candidates = [...store.members.values()]
    .filter((m) => m.role === "member" || m.role === "viewer")
    .sort((a, b) => a.name.localeCompare(b.name));

  const save = (e: FormEvent) => {
    e.preventDefault();
    const next: Errors = {};
    if (name.trim() === "") next.name = "Name the project.";
    const problem = key === project.key ? null : keyProblem(store, key, project.id);
    if (problem !== null) next.key = problem;
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    const patch: Extract<Op, { kind: "project.update" }>["patch"] = {};
    if (name.trim() !== project.name) patch.name = name.trim();
    if (key !== project.key) patch.key = key;
    if (visibility !== project.visibility) patch.visibility = visibility;
    if (color !== project.color) patch.color = color;
    const ops: Op[] = [];
    if (Object.keys(patch).length > 0) ops.push({ kind: "project.update", projectId: project.id, patch });
    const before = new Set(currentMembers);
    if (before.size !== members.size || [...members].some((u) => !before.has(u))) {
      ops.push({ kind: "project.setMembers", projectId: project.id, userIds: [...members].sort() });
    }
    if (ops.length > 0) {
      try {
        client.mutate(ops);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
        return;
      }
    }
    onDone();
  };

  const toggle = (userId: string) =>
    setMembers((prev) => {
      const next = new Set(prev);
      if (!next.delete(userId)) next.add(userId);
      return next;
    });

  return (
    <form onSubmit={save} noValidate className="flex flex-col gap-5">
      <div className="grid grid-cols-[1fr_7rem] gap-3">
        <Field label="Name" error={errors.name}>
          {(props) => <Input {...props} value={name} onChange={(e) => setName(e.target.value)} maxLength={100} />}
        </Field>
        <Field label="Key" error={errors.key}>
          {(props) => (
            <Input
              {...props}
              value={key}
              onChange={(e) => setKey(e.target.value.toUpperCase())}
              maxLength={10}
              className="key-ref uppercase"
              autoCapitalize="characters"
              spellCheck={false}
            />
          )}
        </Field>
      </div>
      {key !== project.key && errors.key === undefined && (
        <p className="-mt-3 text-xs text-ink-2">
          Its issues are renamed too: {project.key}-1 becomes {key || "…"}-1. Links to the old keys stop working.
        </p>
      )}
      <VisibilityChoice value={visibility} onChange={setVisibility} />
      <ProjectColorPicker value={color} onChange={setColor} />
      {visibility === "private" && (
        <fieldset className="flex flex-col gap-1.5">
          <legend className="mb-1 text-sm font-semibold">Members</legend>
          <p className="mb-1 text-xs text-ink-2">Owners and admins see every project. Pick who else sees this one.</p>
          {candidates.length === 0 ? (
            <p className="text-sm text-ink-2">No members or viewers yet. Invite them in Members.</p>
          ) : (
            <ul className="flex flex-col">
              {candidates.map((m) => (
                <li key={m.userId}>
                  <label className="flex h-10 cursor-pointer items-center gap-2.5 rounded-md px-1 transition-colors hover:bg-hover pointer-coarse:h-touch">
                    <input
                      type="checkbox"
                      checked={members.has(m.userId)}
                      onChange={() => toggle(m.userId)}
                      className="size-4 shrink-0 accent-water"
                    />
                    <MemberAvatar name={m.name} image={m.image} />
                    <span className="truncate text-sm">{m.name}</span>
                  </label>
                </li>
              ))}
            </ul>
          )}
        </fieldset>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
        <Button type="submit">Save project</Button>
      </div>
    </form>
  );
});
