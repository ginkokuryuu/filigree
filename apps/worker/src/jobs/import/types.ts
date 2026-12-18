// Shared types for Jira CSV, YouTrack JSON, and Filigree JSONL imports (Task 4.5 & 4.6).
export type ImportSource = "jira-csv" | "youtrack-json" | "filigree-jsonl";

export type ImportedComment = {
  body: string;
  authorEmail?: string;
  createdAt?: number;
};

export type ImportedIssue = {
  /** Stable identifier from the source system (e.g. Jira "PROJ-42", YouTrack "YT-10") used for deterministic idempotent IDs. */
  sourceId: string;
  title: string;
  description: string;
  stateName?: string;
  priority?: 0 | 1 | 2 | 3 | 4;
  assigneeEmail?: string;
  labels?: string[];
  comments?: ImportedComment[];
};

export type ImportRowError = {
  row: number;
  message: string;
};

export type ImportParseResult = {
  issues: ImportedIssue[];
  errors: ImportRowError[];
};

export type ImportJobStatus = "queued" | "running" | "done" | "failed";

export type ImportJob = {
  id: string;
  source: ImportSource;
  projectId: string;
  actorId: string;
  status: ImportJobStatus;
  total: number;
  imported: number;
  skipped: number;
  errors: ImportRowError[];
  createdAt: number;
  updatedAt: number;
};

/** Chunk size for browser-to-worker upload and Workflow steps (under 10 ms CPU per step). */
export const IMPORT_CHUNK_SIZE = 200;

/**
 * Deterministic RFC 4122-shaped UUID derived from SHA-256 of `(namespace, key)`.
 * Used so re-running the same import into the same project generates identical txIds/issueIds/commentIds
 * and `applied_tx` replays them idempotently without creating duplicates.
 */
export async function deterministicUuid(namespace: string, key: string): Promise<string> {
  const bytes = new TextEncoder().encode(`${namespace}\u0000${key}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  // Set version 5 (0101) and RFC 4122 variant (10xx) so every UUID validator accepts it.
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = Array.from(digest.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
