// Task 4.6: browser-side workspace export to JSON Lines (JSONL).
// Walks `GET /api/w/:workspaceId/export?cursor=` in 50-issue pages and builds a downloadable `.jsonl` file
// directly in the browser (never uses R2; works identically with or without FILES).

export interface ExportPage {
  items: unknown[];
  nextCursor: string | null;
}

export async function fetchWorkspaceExportJsonl(
  workspaceId: string,
  opts: { fetch?: typeof fetch; onProgress?: (count: number) => void } = {},
): Promise<{ jsonl: string; count: number }> {
  const fetchFn = opts.fetch ?? fetch;
  const lines: string[] = [];
  let cursor: string | null = null;

  do {
    const query = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
    const res = await fetchFn(`/api/w/${encodeURIComponent(workspaceId)}/export${query}`);
    if (!res.ok) throw new Error(`Export failed with HTTP ${res.status}`);
    const page = (await res.json()) as ExportPage;
    for (const item of page.items) lines.push(JSON.stringify(item));
    opts.onProgress?.(lines.length);
    cursor = page.nextCursor;
  } while (cursor !== null);

  return { jsonl: lines.length > 0 ? `${lines.join("\n")}\n` : "", count: lines.length };
}

/** Downloads the workspace export as `<slug>-export.jsonl` directly in the browser. */
export async function downloadWorkspaceExport(
  workspaceId: string,
  slug: string,
  onProgress?: (count: number) => void,
): Promise<number> {
  const { jsonl, count } = await fetchWorkspaceExportJsonl(workspaceId, { ...(onProgress ? { onProgress } : {}) });
  const blob = new Blob([jsonl], { type: "application/x-ndjson;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = `${slug}-export.jsonl`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    URL.revokeObjectURL(url);
  }
  return count;
}
