// RFC 4180 Jira CSV export parser (Task 4.5).
// Jira CSV exports repeat `Labels` and `Comment` columns; this parser collects all repeated columns per row.
import type { ImportedComment, ImportedIssue, ImportParseResult, ImportRowError } from "./types";

const JIRA_PRIORITY: Record<string, 0 | 1 | 2 | 3 | 4> = {
  highest: 1,
  blocker: 1,
  critical: 1,
  urgent: 1,
  p0: 1,
  high: 2,
  major: 2,
  p1: 2,
  medium: 3,
  normal: 3,
  p2: 3,
  low: 4,
  lowest: 4,
  minor: 4,
  trivial: 4,
  p3: 4,
  none: 0,
};

/** Parses RFC 4180 CSV text into rows of fields, handling quoted fields, escaped quotes (`""`), and embedded newlines. */
export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  // Strip UTF-8 BOM if present.
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/** Parses a Jira comment cell (`date;author;body` or plain text). */
function parseJiraComment(raw: string): ImportedComment | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const firstSemi = trimmed.indexOf(";");
  if (firstSemi > 0) {
    const secondSemi = trimmed.indexOf(";", firstSemi + 1);
    if (secondSemi > firstSemi) {
      const dateStr = trimmed.slice(0, firstSemi).trim();
      const author = trimmed.slice(firstSemi + 1, secondSemi).trim();
      const body = trimmed.slice(secondSemi + 1).trim();
      if (body === "") return null;
      const parsedDate = Date.parse(dateStr);
      return {
        body,
        ...(author.includes("@") ? { authorEmail: author } : {}),
        ...(Number.isFinite(parsedDate) ? { createdAt: parsedDate } : {}),
      };
    }
  }
  return { body: trimmed };
}

/** Parses a Jira CSV export into normalized `ImportedIssue` rows and non-fatal per-row errors. */
export function parseJiraCsv(csv: string): ImportParseResult {
  const rows = parseCsvRows(csv);
  if (rows.length === 0) return { issues: [], errors: [] };

  const header = rows[0]!.map((h) => h.trim().toLowerCase());
  const col = (names: readonly string[]): number => header.findIndex((h) => names.includes(h));
  const cols = (names: readonly string[]): number[] => {
    const out: number[] = [];
    header.forEach((h, i) => {
      if (names.includes(h)) out.push(i);
    });
    return out;
  };

  const iKey = col(["issue key", "key"]);
  const iId = col(["issue id", "id"]);
  const iSummary = col(["summary", "title"]);
  const iDesc = col(["description"]);
  const iStatus = col(["status", "state"]);
  const iPriority = col(["priority"]);
  const iAssignee = col(["assignee", "assignee email"]);
  const iLabels = cols(["labels", "label"]);
  const iComments = cols(["comment", "comments"]);

  if (iSummary < 0) {
    return { issues: [], errors: [{ row: 1, message: "missing required Summary column in CSV header" }] };
  }

  const issues: ImportedIssue[] = [];
  const errors: ImportRowError[] = [];

  for (let r = 1; r < rows.length; r++) {
    const cells = rows[r]!;
    // Ignore completely blank trailing lines.
    if (cells.every((c) => c.trim() === "")) continue;
    const rowNum = r + 1;

    const title = (cells[iSummary] ?? "").trim();
    if (title === "") {
      errors.push({ row: rowNum, message: "missing Summary" });
      continue;
    }

    const rawKey = (iKey >= 0 ? cells[iKey] : "")?.trim() ?? "";
    const rawId = (iId >= 0 ? cells[iId] : "")?.trim() ?? "";
    const sourceId = rawKey || rawId || `row-${rowNum}`;

    const description = iDesc >= 0 ? (cells[iDesc] ?? "") : "";
    const stateName = iStatus >= 0 ? (cells[iStatus] ?? "").trim() : "";
    const rawPriority = iPriority >= 0 ? (cells[iPriority] ?? "").trim().toLowerCase() : "";
    const priority = JIRA_PRIORITY[rawPriority] ?? 0;
    const assignee = iAssignee >= 0 ? (cells[iAssignee] ?? "").trim() : "";

    const labelSet = new Set<string>();
    for (const idx of iLabels) {
      const val = (cells[idx] ?? "").trim();
      if (val === "") continue;
      for (const part of val.split(/[\s,]+/)) {
        const clean = part.trim();
        if (clean !== "") labelSet.add(clean);
      }
    }

    const comments: ImportedComment[] = [];
    for (const idx of iComments) {
      const parsed = parseJiraComment(cells[idx] ?? "");
      if (parsed !== null) comments.push(parsed);
    }

    const item: ImportedIssue = {
      sourceId,
      title,
      description,
      priority,
      ...(stateName !== "" ? { stateName } : {}),
      ...(assignee !== "" ? { assigneeEmail: assignee } : {}),
      ...(labelSet.size > 0 ? { labels: [...labelSet] } : {}),
      ...(comments.length > 0 ? { comments } : {}),
    };
    issues.push(item);
  }

  return { issues, errors };
}
