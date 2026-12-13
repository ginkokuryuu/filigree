// The new project dialog (Projects "+" in the sidebar, "New project" in Settings → Projects): key,
// name, visibility and the project's colour, a legend swatch. The project appears at once; the server
// confirms it. Also the fields the project settings page edits with (`ProjectColorPicker`,
// `VisibilityChoice`), so both say the same thing the same way.
import { defaultProjectColor, isValidProjectKey, type LabelColor, type Project } from "@filigree/domain";
import { useNavigate } from "@tanstack/react-router";
import { observer } from "mobx-react-lite";
import { createContext, useCallback, useContext, useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { activeProjects } from "@/components/issues/create-issue-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { PROJECT_KEYS, swatchColor } from "@/lib/legend";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import { uuidv7 } from "@/sync/sync-client";
import type { WorkspaceStore } from "@/store/workspace-store";

/** `Website` → `WEB`: the first three letters or digits, uppercase, starting with a letter. */
export function keyFrom(name: string): string {
  return name.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^[0-9]+/, "").slice(0, 3);
}

const capitalised = (key: string) => key[0]!.toUpperCase() + key.slice(1);

/** Why `key` cannot be this project's key, or null. Keys are unique among every project, archived ones too. */
export function keyProblem(store: WorkspaceStore, key: string, projectId: string | null): string | null {
  if (!isValidProjectKey(key)) return "2–10 capital letters or digits, starting with a letter.";
  const taken = [...store.projects.values()].find((p) => p.key === key && p.id !== projectId);
  return taken ? `${taken.name} already uses ${key}.` : null;
}

/**
 * The legend swatches as one radio group: a 14px square per key in a 32px target (44px on touch;
 * WCAG 2.5.8 asks 24px),
 * the chosen one ringed in water, and its name written beside the group, so the choice is never colour
 * alone.
 */
export function ProjectColorPicker({
  value,
  onChange,
  label = "Colour",
  keys = PROJECT_KEYS,
}: {
  value: LabelColor;
  onChange: (c: LabelColor) => void;
  label?: string;
  /** The keys offered: a project's (every key but grey) by default; a label takes all ten. */
  keys?: readonly LabelColor[];
}) {
  const name = useId();
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-sm font-semibold">{label}</legend>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <div className="-ml-1 flex flex-wrap">
          {keys.map((key) => (
            <label
              key={key}
              title={capitalised(key)}
              className="relative flex size-8 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-hover has-checked:bg-selected has-focus-visible:outline-2 has-focus-visible:outline-ring pointer-coarse:size-11"
            >
              <input
                type="radio"
                name={name}
                value={key}
                checked={value === key}
                onChange={() => onChange(key)}
                aria-label={capitalised(key)}
                className="peer sr-only"
              />
              <span
                aria-hidden
                className="size-3.5 rounded-[2px] ring-water ring-offset-2 ring-offset-field peer-checked:ring-2"
                style={{ background: swatchColor(key) }}
              />
            </label>
          ))}
        </div>
        <span className="text-sm text-ink-2">{capitalised(value)}</span>
      </div>
    </fieldset>
  );
}

const VISIBILITY = [
  { value: "workspace", name: "Workspace", hint: "Everyone in the workspace sees it." },
  { value: "private", name: "Private", hint: "Only its members see it, and owners and admins." },
] as const;

/** Workspace or private, each with what it means. */
export function VisibilityChoice({
  value,
  onChange,
}: {
  value: Project["visibility"];
  onChange: (v: Project["visibility"]) => void;
}) {
  const name = useId();
  return (
    <fieldset className="flex flex-col gap-1.5">
      <legend className="mb-1.5 text-sm font-semibold">Visibility</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {VISIBILITY.map((v) => (
          <label
            key={v.value}
            className="flex cursor-pointer items-start gap-2.5 rounded-md border bg-field px-3 py-2.5 transition-colors hover:bg-[color-mix(in_srgb,var(--field),var(--ink)_4%)] has-checked:border-water has-checked:bg-selected has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring dark:bg-legend"
          >
            <input
              type="radio"
              name={name}
              value={v.value}
              checked={value === v.value}
              onChange={() => onChange(v.value)}
              className="mt-0.5 size-4 shrink-0 accent-water"
            />
            <span className="flex flex-col">
              <span className="text-sm font-semibold">{v.name}</span>
              <span className="text-xs text-ink-2">{v.hint}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** A labelled field with its hint or its error under it. */
export function Field({
  label,
  hint,
  error,
  className,
  children,
}: {
  label: string;
  hint?: string | undefined;
  error?: string | undefined;
  className?: string;
  children: (props: { id: string; "aria-invalid": boolean; "aria-describedby"?: string }) => ReactNode;
}) {
  const id = useId();
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <label htmlFor={id} className="text-sm font-semibold">
        {label}
      </label>
      {children({ id, "aria-invalid": error !== undefined, ...(describedBy ? { "aria-describedby": describedBy } : {}) })}
      {error ? (
        <p id={`${id}-error`} className="text-xs text-destructive">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-xs text-ink-2">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

interface ProjectDialog {
  open: () => void;
}

const ProjectDialogContext = createContext<ProjectDialog | null>(null);

export function useProjectDialog(): ProjectDialog {
  const value = useContext(ProjectDialogContext);
  if (value === null) throw new Error("useProjectDialog outside ProjectDialogProvider");
  return value;
}

/** Holds the dialog above the shell, so the drawer can close while it stays open. */
export function ProjectDialogProvider({ children }: { children: ReactNode }) {
  // A new key per opening resets the form.
  const [session, setSession] = useState<number | null>(null);
  const open = useCallback(() => setSession((s) => (s ?? 0) + 1), []);
  const value = useMemo(() => ({ open }), [open]);
  return (
    <ProjectDialogContext.Provider value={value}>
      {children}
      <Dialog open={session !== null} onOpenChange={(o) => !o && setSession(null)}>
        {session !== null && <NewProjectForm key={session} onDone={() => setSession(null)} />}
      </Dialog>
    </ProjectDialogContext.Provider>
  );
}

interface Errors {
  name?: string;
  key?: string;
  form?: string;
}

const NewProjectForm = observer(function NewProjectForm({ onDone }: { onDone: () => void }) {
  const { store, client, workspace } = useWorkspace();
  const navigate = useNavigate();
  const [projectId] = useState(uuidv7);
  const [name, setName] = useState("");
  const [key, setKey] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<Project["visibility"]>("workspace");
  // The first colour no active project shows, as the server would choose.
  const [color, setColor] = useState<LabelColor>(() => defaultProjectColor(projectId, activeProjects(store)));
  const [errors, setErrors] = useState<Errors>({});
  const keyValue = key ?? keyFrom(name);

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const next: Errors = {};
    if (name.trim() === "") next.name = "Name the project.";
    const problem = keyProblem(store, keyValue, null);
    if (problem !== null) next.key = problem;
    setErrors(next);
    if (Object.keys(next).length > 0) return;
    try {
      client.mutate([{ kind: "project.create", projectId, key: keyValue, name: name.trim(), visibility, color }]);
    } catch (err) {
      setErrors({ form: err instanceof Error ? err.message : String(err) });
      return;
    }
    onDone();
    void navigate({ to: "/w/$slug/issues", params: { slug: workspace.slug }, search: { project: keyValue } });
  };

  return (
    <DialogContent className="gap-0 p-0 sm:max-w-lg">
      <form onSubmit={submit} noValidate>
        <div className="flex flex-col gap-5 px-5 pt-5 pb-5">
          <div className="flex flex-col gap-1">
            <DialogTitle className="text-lg leading-6 font-bold">New project</DialogTitle>
            <DialogDescription className="text-sm text-ink-2">Its key starts every issue key in it, as in {keyValue || "KEY"}-1.</DialogDescription>
          </div>
          <div className="grid grid-cols-[1fr_7rem] gap-3">
            <Field label="Name" error={errors.name}>
              {(props) => (
                <Input
                  {...props}
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Website"
                  maxLength={100}
                />
              )}
            </Field>
            <Field label="Key" error={errors.key}>
              {(props) => (
                <Input
                  {...props}
                  value={keyValue}
                  onChange={(e) => setKey(e.target.value.toUpperCase())}
                  placeholder="WEB"
                  maxLength={10}
                  className="key-ref uppercase"
                  autoCapitalize="characters"
                  spellCheck={false}
                />
              )}
            </Field>
          </div>
          <VisibilityChoice value={visibility} onChange={setVisibility} />
          <ProjectColorPicker value={color} onChange={setColor} />
        </div>
        <DialogFooter className="items-center border-t px-5 py-3 sm:justify-between">
          <p role="alert" className="text-sm text-destructive">
            {errors.form}
          </p>
          <Button type="submit">Create project</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
});
