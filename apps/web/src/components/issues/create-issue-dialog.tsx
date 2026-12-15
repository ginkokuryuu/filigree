// The create issue dialog (UI layout spec §6): title, description, then property chips (project,
// status). `Ctrl/⌘ Enter` creates. The issue appears at once with a provisional `KEY-?` key.
import { issueTextError, type Project } from "@filigree/domain";
import { ChevronDown } from "lucide-react";
import { observer } from "mobx-react-lite";
import { createContext, useCallback, useContext, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { projectSwatch } from "@/lib/legend";
import { useWorkspace } from "@/lib/workspace-runtime";
import { uuidv7 } from "@/sync/sync-client";
import type { WorkspaceStore } from "@/store/workspace-store";
import { StatusIcon } from "./status-icon";

interface CreateIssue {
  /** Opens the dialog, with this project (and this state of it) preselected when given. */
  open: (projectId?: string, stateId?: string) => void;
}

const CreateIssueContext = createContext<CreateIssue | null>(null);

export function useCreateIssue(): CreateIssue {
  const value = useContext(CreateIssueContext);
  if (value === null) throw new Error("useCreateIssue outside CreateIssueProvider");
  return value;
}

/** Active projects, ordered by key. */
export function activeProjects(store: WorkspaceStore): Project[] {
  return [...store.projects.values()].filter((p) => p.archivedAt === null).sort((a, b) => a.key.localeCompare(b.key));
}

/** The workflow states of a project, in order. */
export function statesOf(store: WorkspaceStore, projectId: string) {
  return [...store.workflowStates.values()].filter((s) => s.projectId === projectId).sort((a, b) => a.position - b.position);
}

export function CreateIssueProvider({ children }: { children: ReactNode }) {
  // A new key per opening resets the form.
  const [session, setSession] = useState<{ key: number; projectId: string | undefined; stateId: string | undefined } | null>(
    null,
  );
  const open = useCallback(
    (projectId?: string, stateId?: string) => setSession((s) => ({ key: (s?.key ?? 0) + 1, projectId, stateId })),
    [],
  );
  const value = useMemo(() => ({ open }), [open]);
  return (
    <CreateIssueContext.Provider value={value}>
      {children}
      <Dialog open={session !== null} onOpenChange={(o) => !o && setSession(null)}>
        {session !== null && (
          <CreateIssueForm
            key={session.key}
            initialProjectId={session.projectId}
            initialStateId={session.stateId}
            onDone={() => setSession(null)}
          />
        )}
      </Dialog>
    </CreateIssueContext.Provider>
  );
}

const CreateIssueForm = observer(function CreateIssueForm({
  initialProjectId,
  initialStateId,
  onDone,
}: {
  initialProjectId: string | undefined;
  initialStateId: string | undefined;
  onDone: () => void;
}) {
  const { store, client } = useWorkspace();
  const projects = activeProjects(store);
  const [pickedProjectId, setProjectId] = useState(initialProjectId);
  // Derived at render, so a dialog opened before the projects have loaded gets one when they arrive.
  const projectId = pickedProjectId ?? projects[0]?.id;
  const [stateId, setStateId] = useState<string | undefined>(initialStateId);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);

  const project = projectId === undefined ? undefined : store.projects.get(projectId);
  const states = project ? statesOf(store, project.id) : [];
  // The server's default: the first `unstarted` state.
  const state = states.find((s) => s.id === stateId) ?? states.find((s) => s.category === "unstarted") ?? states[0];

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    const trimmed = title.trim();
    if (trimmed === "") {
      setError("Give the issue a title.");
      return;
    }
    if (project === undefined) {
      setError("Choose a project.");
      return;
    }
    // The full-text index's cap on an issue's text (`ISSUE_TEXT_MAX_BYTES`), said here before anything is sent.
    const tooLong = issueTextError(trimmed, description);
    if (tooLong !== null) {
      setError(tooLong);
      return;
    }
    try {
      client.mutate([
        {
          kind: "issue.create",
          issueId: uuidv7(),
          projectId: project.id,
          title: trimmed,
          ...(description.trim() === "" ? {} : { description }),
          ...(state === undefined ? {} : { stateId: state.id }),
        },
      ]);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <DialogContent
      className="gap-0 p-0 sm:max-w-xl"
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          submit();
        }
      }}
    >
      <form onSubmit={submit} noValidate>
        <div className="flex flex-col gap-1 px-5 pt-5">
          <DialogTitle className="text-lg leading-6 font-bold">New issue</DialogTitle>
          <DialogDescription className="sr-only">Title, description, project and status of the new issue.</DialogDescription>
          <Input
            aria-label="Title"
            autoFocus
            placeholder="Issue title"
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
              setError(null);
            }}
            aria-invalid={error !== null && title.trim() === ""}
            className="h-auto border-0 bg-transparent px-0 py-2 text-lg font-semibold focus-visible:ring-0 md:text-lg"
          />
          <Textarea
            aria-label="Description"
            placeholder="Add a description…"
            value={description}
            onChange={(e) => {
              setDescription(e.target.value);
              setError(null);
            }}
            aria-invalid={error !== null && issueTextError(title.trim(), description) !== null}
            className="max-h-[50dvh] min-h-24 resize-none overflow-y-auto border-0 bg-transparent px-0 focus-visible:ring-0"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2 px-5 pt-2 pb-4">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button type="button" variant="outline" size="sm" aria-label={`Project: ${project?.name ?? "none"}`}>
                {project && (
                  <span
                    aria-hidden
                    className="size-2.5 shrink-0 rounded-[1px]"
                    style={{ background: `var(--label-${projectSwatch(project)})` }}
                  />
                )}
                <span className="key-ref text-xs text-ink-2">{project?.key}</span>
                {project?.name ?? "Project"}
                <ChevronDown className="text-ink-2" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent className="w-56">
              <DropdownMenuRadioGroup
                value={projectId ?? ""}
                onValueChange={(id) => {
                  setProjectId(id);
                  setStateId(undefined);
                }}
              >
                {projects.map((p) => (
                  <DropdownMenuRadioItem key={p.id} value={p.id}>
                    <span
                      aria-hidden
                      className="size-2.5 shrink-0 rounded-[1px]"
                      style={{ background: `var(--label-${projectSwatch(p)})` }}
                    />
                    <span className="w-key-sm key-ref text-xs text-ink-2">{p.key}</span>
                    {p.name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          {state && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="outline" size="sm" aria-label={`Status: ${state.name}`}>
                  <StatusIcon category={state.category} {...store.stateLook(state.id)} />
                  {state.name}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent className="w-48">
                <DropdownMenuRadioGroup value={state.id} onValueChange={setStateId}>
                  {states.map((s) => (
                    <DropdownMenuRadioItem key={s.id} value={s.id}>
                      <StatusIcon category={s.category} {...store.stateLook(s.id)} />
                      {s.name}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
        <DialogFooter className="items-center border-t px-5 py-3 sm:justify-between">
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
          <div className="flex items-center gap-3">
            <span className="hidden text-xs text-ink-2 sm:inline">
              <kbd className="font-sans">Ctrl</kbd> + <kbd className="font-sans">Enter</kbd>
            </span>
            <Button type="submit">Create issue</Button>
          </div>
        </DialogFooter>
      </form>
    </DialogContent>
  );
});
