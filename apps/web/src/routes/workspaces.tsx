// `/`: the user's workspaces, and the create-workspace form (UI layout spec §7: name, URL slug, first
// project key and name). With no workspace yet, the form is the whole page.
import { isValidProjectKey } from "@filigree/domain";
import { Link, Navigate, useNavigate } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useEffect, useId, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { displayName, loadMe, me, signOut } from "@/lib/session";
import { closeWorkspace } from "@/lib/workspace-runtime";
import { initialOf } from "@/lib/utils";

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** `Acme Inc.` → `acme-inc`. */
function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

/** `Website` → `WEB`: the first letters, uppercase, 2–10 characters starting with a letter. */
function keyFrom(name: string): string {
  const letters = name.toUpperCase().replace(/[^A-Z0-9]/g, "").replace(/^[0-9]+/, "");
  return letters.slice(0, 3);
}

interface Errors {
  name?: string;
  slug?: string;
  key?: string;
  projectName?: string;
  form?: string;
}

function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error: string | undefined;
  children: (props: { id: string; "aria-invalid": boolean; "aria-describedby"?: string }) => ReactNode;
}) {
  const id = useId();
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {children({ id, "aria-invalid": error !== undefined, ...(describedBy ? { "aria-describedby": describedBy } : {}) })}
      {error ? (
        <p id={`${id}-error`} className="text-xs text-destructive">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

function CreateWorkspaceForm() {
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState<string | null>(null);
  const [projectName, setProjectName] = useState("");
  const [key, setKey] = useState<string | null>(null);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);

  const slugValue = slug ?? slugify(name);
  const keyValue = key ?? keyFrom(projectName);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const next: Errors = {};
    if (name.trim() === "") next.name = "Name the workspace.";
    if (!SLUG.test(slugValue) || slugValue.length > 64) next.slug = "Use lowercase letters, digits and single hyphens.";
    if (projectName.trim() === "") next.projectName = "Name the first project.";
    if (!isValidProjectKey(keyValue)) next.key = "2–10 capital letters or digits, starting with a letter.";
    setErrors(next);
    if (Object.keys(next).length > 0) return;

    setBusy(true);
    try {
      const res = await fetch("/api/workspaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: name.trim(), slug: slugValue, firstProject: { key: keyValue, name: projectName.trim() } }),
      });
      if (res.status === 409) {
        setErrors({ slug: "That URL is taken. Choose another." });
        return;
      }
      if (res.status === 401) {
        await navigate({ to: "/sign-in" });
        return;
      }
      if (!res.ok) {
        setErrors({ form: "The workspace couldn't be created. Try again in a moment." });
        return;
      }
      const created = (await res.json()) as { slug: string };
      await loadMe(true);
      await navigate({ to: "/w/$slug/issues", params: { slug: created.slug } });
    } catch {
      setErrors({ form: "Filigree can't reach the server. Check your connection and try again." });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} noValidate className="flex flex-col gap-4">
      <Field label="Workspace name" error={errors.name}>
        {(props) => <Input {...props} value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme" maxLength={100} />}
      </Field>
      <Field label="URL" hint={`Your workspace will live at /w/${slugValue || "…"}`} error={errors.slug}>
        {(props) => (
          <Input
            {...props}
            value={slugValue}
            onChange={(e) => setSlug(e.target.value.toLowerCase())}
            placeholder="acme"
            maxLength={64}
            autoCapitalize="none"
            spellCheck={false}
          />
        )}
      </Field>
      <div className="grid grid-cols-[1fr_7rem] gap-3">
        <Field label="First project" error={errors.projectName}>
          {(props) => (
            <Input
              {...props}
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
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
              className="font-mono uppercase"
              autoCapitalize="characters"
              spellCheck={false}
            />
          )}
        </Field>
      </div>
      {errors.form && (
        <p role="alert" className="text-sm text-destructive">
          {errors.form}
        </p>
      )}
      <Button type="submit" disabled={busy} className="self-start">
        {busy ? "Creating…" : "Create workspace"}
      </Button>
    </form>
  );
}

export const WorkspacesPage = observer(function WorkspacesPage() {
  const navigate = useNavigate();
  useEffect(() => void loadMe(), []);
  const state = me();

  if (state === null) return <Navigate to="/sign-in" />;
  if (state === undefined) return <div className="min-h-dvh" aria-busy="true" />;
  if (state === "error") {
    return (
      <div className="grid min-h-dvh place-items-center p-4">
        <div className="flex flex-col items-start gap-3">
          <h1 className="text-base font-semibold">Filigree can't reach the server</h1>
          <Button variant="outline" onClick={() => void loadMe(true)}>
            Try again
          </Button>
        </div>
      </div>
    );
  }

  const leave = async () => {
    await signOut();
    closeWorkspace();
    await navigate({ to: "/sign-in" });
  };
  const hasWorkspaces = state.workspaces.length > 0;

  return (
    <div className="min-h-dvh bg-muted/40">
      <div className="mx-auto flex max-w-lg flex-col gap-8 px-4 py-12">
        <header className="flex items-center justify-between gap-4 text-sm">
          <span className="font-semibold tracking-tight">Filigree</span>
          <span className="flex min-w-0 items-center gap-3 text-muted-foreground">
            <span className="truncate">{displayName(state.user)}</span>
            <Button variant="ghost" size="sm" onClick={() => void leave()}>
              Sign out
            </Button>
          </span>
        </header>

        {hasWorkspaces && (
          <main className="flex flex-col gap-3">
            <h1 className="text-xl font-semibold tracking-tight">Your workspaces</h1>
            <ul className="flex flex-col overflow-hidden rounded-xl border bg-card">
              {state.workspaces.map((w) => (
                <li key={w.id} className="border-b last:border-b-0">
                  <Link
                    to="/w/$slug/issues"
                    params={{ slug: w.slug }}
                    className="flex h-14 items-center gap-3 px-4 outline-none hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset"
                  >
                    <span
                      aria-hidden
                      className="flex size-8 items-center justify-center rounded-md bg-primary text-sm font-semibold text-primary-foreground"
                    >
                      {initialOf(w.name)}
                    </span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-sm font-medium">{w.name}</span>
                      <span className="truncate text-xs text-muted-foreground">/w/{w.slug}</span>
                    </span>
                    <ChevronRight aria-hidden className="size-4 text-muted-foreground" />
                  </Link>
                </li>
              ))}
            </ul>
          </main>
        )}

        <section aria-labelledby="create-workspace" className="flex flex-col gap-4 rounded-xl border bg-card p-6">
          {hasWorkspaces ? (
            <h2 id="create-workspace" className="text-base font-semibold">
              Create another workspace
            </h2>
          ) : (
            <div className="flex flex-col gap-1">
              <h1 id="create-workspace" className="text-xl font-semibold tracking-tight">
                Create your workspace
              </h1>
              <p className="text-sm text-muted-foreground">A workspace holds your team's projects and their issues.</p>
            </div>
          )}
          <CreateWorkspaceForm />
        </section>
      </div>
    </div>
  );
});
