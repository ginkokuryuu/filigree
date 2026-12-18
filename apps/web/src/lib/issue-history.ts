// On-demand issue history client (Task 4.1):
//   GET /api/w/:workspaceId/issues/:key/history?commentsCursor=&activityCursor=
// Used both to load older comments & activity for an active issue (activity is omitted from snapshots, comments
// capped at 20) and to open an archived or old (>180d) issue that is not held in the local store.
import type { Activity, Attachment, Comment, Issue } from "@filigree/domain";
import { EXPECTED_USER_HEADER, PROTOCOL_HEADER, PROTOCOL_VERSION } from "@filigree/sync";

export interface IssueHistoryResponse {
  issue: Issue;
  key: string;
  labelIds: string[];
  attachments: Attachment[];
  comments: { items: Comment[]; nextCursor: string | null };
  activity: { items: Activity[]; nextCursor: string | null };
}

export interface LoadedHistory {
  issue: Issue;
  key: string;
  labelIds: string[];
  attachments: Attachment[];
  comments: Comment[];
  activity: Activity[];
  nextCommentsCursor: string | null;
  nextActivityCursor: string | null;
}

export type FetchHistoryResult =
  | { ok: true; data: LoadedHistory }
  | { ok: false; status: number };

const CACHE_MAX = 64;
const cache = new Map<string, LoadedHistory>();

function cacheKey(workspaceId: string, key: string): string {
  return `${workspaceId}:${key.trim().toUpperCase()}`;
}

export function getCachedHistory(workspaceId: string, key: string): LoadedHistory | undefined {
  return cache.get(cacheKey(workspaceId, key));
}

export function clearHistoryCache(): void {
  cache.clear();
}

function putCache(workspaceId: string, key: string, value: LoadedHistory): void {
  const k = cacheKey(workspaceId, key);
  cache.delete(k);
  cache.set(k, value);
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function mergeById<T extends { id: string }>(existing: readonly T[], incoming: readonly T[]): T[] {
  const map = new Map<string, T>();
  for (const item of existing) map.set(item.id, item);
  for (const item of incoming) map.set(item.id, item);
  return [...map.values()];
}

export async function fetchIssueHistory(
  workspaceId: string,
  key: string,
  opts: {
    userId?: string;
    commentsCursor?: string | null;
    activityCursor?: string | null;
    signal?: AbortSignal;
    force?: boolean;
  } = {},
): Promise<FetchHistoryResult> {
  const isFirstPage = !opts.commentsCursor && !opts.activityCursor;
  if (isFirstPage && !opts.force) {
    const cached = getCachedHistory(workspaceId, key);
    if (cached !== undefined) return { ok: true, data: cached };
  }

  const params = new URLSearchParams();
  if (opts.commentsCursor) params.set("commentsCursor", opts.commentsCursor);
  if (opts.activityCursor) params.set("activityCursor", opts.activityCursor);
  const qs = params.toString();
  const url = `/api/w/${encodeURIComponent(workspaceId)}/issues/${encodeURIComponent(key)}/history${qs ? `?${qs}` : ""}`;
  const headers: Record<string, string> = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
  if (opts.userId) headers[EXPECTED_USER_HEADER] = opts.userId;

  const res = await fetch(url, opts.signal ? { headers, signal: opts.signal } : { headers });
  if (!res.ok) return { ok: false, status: res.status };
  const body = (await res.json()) as IssueHistoryResponse;
  const prev = getCachedHistory(workspaceId, key);
  const merged: LoadedHistory = isFirstPage || prev === undefined
    ? {
        issue: body.issue,
        key: body.key,
        labelIds: body.labelIds,
        attachments: body.attachments,
        comments: body.comments.items,
        activity: body.activity.items,
        nextCommentsCursor: body.comments.nextCursor,
        nextActivityCursor: body.activity.nextCursor,
      }
    : {
        issue: body.issue,
        key: body.key,
        labelIds: body.labelIds,
        attachments: body.attachments,
        comments: mergeById(prev.comments, body.comments.items),
        activity: mergeById(prev.activity, body.activity.items),
        nextCommentsCursor: opts.commentsCursor ? body.comments.nextCursor : prev.nextCommentsCursor,
        nextActivityCursor: opts.activityCursor ? body.activity.nextCursor : prev.nextActivityCursor,
      };
  putCache(workspaceId, key, merged);
  return { ok: true, data: merged };
}
