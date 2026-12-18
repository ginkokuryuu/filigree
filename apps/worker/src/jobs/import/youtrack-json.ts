// YouTrack JSON export & Filigree JSONL export parser (Task 4.5 & 4.6).
import type { ImportedComment, ImportedIssue, ImportParseResult, ImportRowError } from "./types";

const YOUTRACK_PRIORITY: Record<string, 0 | 1 | 2 | 3 | 4> = {
  "show-stopper": 1,
  showstopper: 1,
  critical: 1,
  urgent: 1,
  highest: 1,
  major: 2,
  high: 2,
  normal: 3,
  medium: 3,
  minor: 4,
  low: 4,
  lowest: 4,
  none: 0,
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function readCustomField(fields: unknown, name: string): unknown {
  if (!Array.isArray(fields)) return undefined;
  const target = name.toLowerCase();
  for (const f of fields) {
    if (isRecord(f) && typeof f.name === "string" && f.name.toLowerCase() === target) {
      return f.value;
    }
  }
  return undefined;
}

function readPriority(raw: unknown): 0 | 1 | 2 | 3 | 4 {
  if (typeof raw === "number" && raw >= 0 && raw <= 4 && Number.isInteger(raw)) return raw as 0 | 1 | 2 | 3 | 4;
  if (typeof raw === "string") return YOUTRACK_PRIORITY[raw.trim().toLowerCase()] ?? 0;
  if (isRecord(raw) && typeof raw.name === "string") return YOUTRACK_PRIORITY[raw.name.trim().toLowerCase()] ?? 0;
  return 0;
}

function readEmail(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
  if (isRecord(raw)) {
    if (typeof raw.email === "string" && raw.email.trim() !== "") return raw.email.trim();
    if (typeof raw.login === "string" && raw.login.trim() !== "") return raw.login.trim();
  }
  return undefined;
}

function readStateName(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim() !== "") return raw.trim();
  if (isRecord(raw) && typeof raw.name === "string" && raw.name.trim() !== "") return raw.name.trim();
  return undefined;
}

function normalizeRecord(raw: unknown, row: number): { issue?: ImportedIssue; error?: ImportRowError } {
  if (!isRecord(raw)) return { error: { row, message: "expected an issue object" } };

  const titleRaw = typeof raw.summary === "string" ? raw.summary : typeof raw.title === "string" ? raw.title : "";
  const title = titleRaw.trim();
  if (title === "") return { error: { row, message: "missing summary/title" } };

  const sourceId =
    (typeof raw.idReadable === "string" && raw.idReadable.trim()) ||
    (typeof raw.key === "string" && raw.key.trim()) ||
    (typeof raw.id === "string" && raw.id.trim()) ||
    `row-${row}`;

  const description = typeof raw.description === "string" ? raw.description : "";

  const stateName =
    readStateName(raw.state) ??
    readStateName(raw.stateName) ??
    readStateName(readCustomField(raw.customFields, "State"));

  const priority =
    raw.priority !== undefined
      ? readPriority(raw.priority)
      : readPriority(readCustomField(raw.customFields, "Priority"));

  const assigneeEmail =
    readEmail(raw.assignee) ??
    readEmail(raw.assigneeEmail) ??
    readEmail(readCustomField(raw.customFields, "Assignee"));

  const labels: string[] = [];
  const rawTags = Array.isArray(raw.tags) ? raw.tags : Array.isArray(raw.labels) ? raw.labels : [];
  for (const t of rawTags) {
    if (typeof t === "string" && t.trim() !== "") labels.push(t.trim());
    else if (isRecord(t) && typeof t.name === "string" && t.name.trim() !== "") labels.push(t.name.trim());
  }

  const comments: ImportedComment[] = [];
  if (Array.isArray(raw.comments)) {
    for (const c of raw.comments) {
      if (!isRecord(c)) continue;
      const body = (typeof c.text === "string" ? c.text : typeof c.body === "string" ? c.body : "").trim();
      if (body === "") continue;
      const authorEmail = readEmail(c.author);
      const createdAt =
        typeof c.created === "number"
          ? c.created
          : typeof c.createdAt === "number"
            ? c.createdAt
            : undefined;
      comments.push({
        body,
        ...(authorEmail !== undefined ? { authorEmail } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
      });
    }
  }

  return {
    issue: {
      sourceId,
      title,
      description,
      priority,
      ...(stateName !== undefined ? { stateName } : {}),
      ...(assigneeEmail !== undefined ? { assigneeEmail } : {}),
      ...(labels.length > 0 ? { labels } : {}),
      ...(comments.length > 0 ? { comments } : {}),
    },
  };
}

/** Parses a YouTrack JSON export (top-level array or `{ issues: [...] }`). */
export function parseYouTrackJson(json: string): ImportParseResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (e) {
    return { issues: [], errors: [{ row: 1, message: `invalid JSON: ${e instanceof Error ? e.message : String(e)}` }] };
  }
  const list = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.issues) ? parsed.issues : null;
  if (list === null) {
    return { issues: [], errors: [{ row: 1, message: "expected a JSON array of issues or { issues: [...] }" }] };
  }
  const issues: ImportedIssue[] = [];
  const errors: ImportRowError[] = [];
  for (let i = 0; i < list.length; i++) {
    const res = normalizeRecord(list[i], i + 1);
    if (res.issue) issues.push(res.issue);
    if (res.error) errors.push(res.error);
  }
  return { issues, errors };
}

/** Parses Filigree's own JSON Lines export (`GET /api/w/:id/export`, Task 4.6) so exports round-trip through the importer. */
export function parseFiligreeJsonl(jsonl: string): ImportParseResult {
  const issues: ImportedIssue[] = [];
  const errors: ImportRowError[] = [];
  const lines = jsonl.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (line === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (e) {
      errors.push({ row: i + 1, message: `invalid JSON line: ${e instanceof Error ? e.message : String(e)}` });
      continue;
    }
    const res = normalizeRecord(parsed, i + 1);
    if (res.issue) issues.push(res.issue);
    if (res.error) errors.push(res.error);
  }
  return { issues, errors };
}
