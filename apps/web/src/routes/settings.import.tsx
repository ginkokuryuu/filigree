// `/w/:slug/settings/import` (Tasks 4.5 & 4.6): import Jira CSV, YouTrack JSON, or Filigree JSONL exports,
// and download a full workspace JSONL export. Neither path uses R2.
import { can } from "@filigree/domain";
import { observer } from "mobx-react-lite";
import { useState, type ChangeEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { downloadWorkspaceExport } from "@/lib/export";
import { useWorkspace } from "@/lib/workspace-runtime";
import { SettingsSection } from "@/routes/settings";

type SourceFormat = "jira-csv" | "youtrack-json" | "filigree-jsonl";

interface ImportJobView {
  id?: string;
  jobId?: string;
  status: "queued" | "running" | "done" | "failed";
  total?: number;
  imported?: number;
  skipped?: number;
  errors?: { row: number; message: string }[];
}

export const ImportPage = observer(function ImportPage() {
  const { workspace, store, user } = useWorkspace();
  const me = store.members.get(user.id);
  const canImport = me !== undefined && can(me.role, "issue.write");
  const projects = [...store.projects.values()].filter((p) => p.archivedAt === null).sort((a, b) => a.key.localeCompare(b.key));

  const [projectId, setProjectId] = useState<string>(() => projects[0]?.id ?? "");
  const [source, setSource] = useState<SourceFormat>("jira-csv");
  const [busy, setBusy] = useState(false);
  const [job, setJob] = useState<ImportJobView | null>(null);
  const [exporting, setExporting] = useState(false);
  const [exportedCount, setExportedCount] = useState<number | null>(null);

  const selectedProject = projectId || projects[0]?.id || "";

  async function pollJob(jobId: string): Promise<void> {
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 1_000));
      const res = await fetch(`/api/w/${encodeURIComponent(workspace.id)}/import/${encodeURIComponent(jobId)}`);
      if (!res.ok) return;
      const next = (await res.json()) as ImportJobView;
      setJob(next);
      if (next.status === "done" || next.status === "failed") return;
    }
  }

  async function onFileSelected(e: ChangeEvent<HTMLInputElement>): Promise<void> {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !selectedProject) return;
    setBusy(true);
    setJob(null);
    try {
      const content = await file.text();
      const res = await fetch(`/api/w/${encodeURIComponent(workspace.id)}/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source, projectId: selectedProject, content }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        toast.error(body.message ?? `Import failed (HTTP ${res.status})`);
        return;
      }
      const data = (await res.json()) as ImportJobView;
      setJob(data);
      const id = data.id ?? data.jobId;
      if ((data.status === "queued" || data.status === "running") && id) {
        await pollJob(id);
      } else if (data.status === "done") {
        toast.success(`Imported ${data.imported ?? 0} issues`);
      }
    } catch (err) {
      toast.error(`Import failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function onExport(): Promise<void> {
    setExporting(true);
    setExportedCount(0);
    try {
      const count = await downloadWorkspaceExport(workspace.id, workspace.slug, (n) => setExportedCount(n));
      toast.success(`Exported ${count} issues`);
    } catch (err) {
      toast.error(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="flex flex-col gap-10">
      <SettingsSection
        labelledBy="import-heading"
        title="Import issues"
        description="Import from a Jira CSV export, a YouTrack JSON export, or a Filigree JSONL export. Re-running the same file is idempotent, and imported issues send no notifications."
      >
        {!canImport ? (
          <p className="text-sm text-ink-2">You need member permissions to import issues.</p>
        ) : projects.length === 0 ? (
          <p className="text-sm text-ink-2">Create a project first before importing issues.</p>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="import-project" className="text-sm font-medium">
                Target project
              </label>
              <select
                id="import-project"
                value={selectedProject}
                onChange={(e) => setProjectId(e.target.value)}
                className="h-9 rounded-md border bg-field px-2.5 text-sm"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.key} — {p.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="import-format" className="text-sm font-medium">
                Export format
              </label>
              <select
                id="import-format"
                value={source}
                onChange={(e) => setSource(e.target.value as SourceFormat)}
                className="h-9 rounded-md border bg-field px-2.5 text-sm"
              >
                <option value="jira-csv">Jira CSV export (.csv)</option>
                <option value="youtrack-json">YouTrack JSON export (.json)</option>
                <option value="filigree-jsonl">Filigree export (.jsonl)</option>
              </select>
            </div>
            <div>
              <input
                type="file"
                accept={source === "jira-csv" ? ".csv,text/csv" : ".json,.jsonl,application/json"}
                disabled={busy}
                onChange={(e) => void onFileSelected(e)}
                className="text-sm file:mr-3 file:rounded-md file:border file:bg-field file:px-3 file:py-1.5 file:text-sm file:font-medium hover:file:bg-hover"
              />
            </div>
            {job !== null && (
              <div className="rounded-md border bg-field p-3 text-sm">
                <p className="font-medium">
                  Status: {job.status}
                  {job.imported !== undefined ? ` — ${job.imported} imported` : ""}
                  {job.skipped ? `, ${job.skipped} skipped` : ""}
                </p>
                {job.errors && job.errors.length > 0 && (
                  <ul className="mt-2 list-disc space-y-1 pl-5 text-xs text-ink-2">
                    {job.errors.slice(0, 10).map((err, i) => (
                      <li key={i}>
                        Row {err.row}: {err.message}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        labelledBy="export-heading"
        title="Export workspace"
        description="Download all visible issues, comments, and activity as JSON Lines (.jsonl). Built directly in your browser without file storage."
      >
        <div className="flex items-center gap-3">
          <Button variant="outline" size="sm" disabled={exporting} onClick={() => void onExport()}>
            {exporting ? `Exporting (${exportedCount ?? 0})…` : "Download JSONL export"}
          </Button>
        </div>
      </SettingsSection>
    </div>
  );
});
