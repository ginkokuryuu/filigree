// The only module that holds Durable Object stubs (decision 0004 §Decision 6, rule 3; enforced by
// ESLint `no-restricted-syntax` on `getByName`, `idFromName`, `idFromString` and `newUniqueId`, dotted,
// computed or destructured). Anything a user sees as one list
// across projects is merged here. It runs no SQL. In Phase 1 a workspace is one object, so every
// function is a pass-through to that object; Phase 4 routes projects to their own objects.
import { SEARCH_MAX_OFFSET, SEARCH_PAGE_SIZE, type FacetField, type QueryNode } from "@filigree/query";
import { workspaceObjectName, type Actor, type ObjectName, type Transaction } from "@filigree/sync";
import type { Env } from "../env";
import type { ApplyResult } from "./apply";
import type { DownloadTarget, SubmitOptions, UploadTarget, WorkspaceObject } from "./object";
import type {
  IssueByKeyOptions,
  IssueDetail,
  IssueHistoryOptions,
  IssueHistoryPage,
  LabelRef,
  ListPage,
  Lookup,
  MemberView,
  ProjectView,
  ReadRefusal,
  Resolved,
  StateView,
} from "./reads";
import {
  isHostCursor,
  sortCounts,
  type FacetCount,
  type FacetRefusal,
  type HostCursor,
  type HostSearchPage,
  type SearchIssue,
  type SearchRefusal,
} from "./search";

type Bindings = Pick<Env, "WORKSPACE">;

/** The workspace's own object. */
export function workspaceStub(env: Bindings, workspaceId: string): DurableObjectStub<WorkspaceObject> {
  return env.WORKSPACE.getByName(workspaceObjectName(workspaceId));
}

/** The object that hosts `object`. Phase 1: only the workspace object exists. */
export function hostStub(env: Bindings, workspaceId: string, object: ObjectName): DurableObjectStub<WorkspaceObject> {
  if (object !== workspaceObjectName(workspaceId)) {
    throw new Error(`unknown sync object ${object} for workspace ${workspaceId}`);
  }
  return workspaceStub(env, workspaceId);
}

/** The object that hosts `projectId` (where its transactions commit). Phase 1: the workspace object. */
export function projectHostStub(env: Bindings, workspaceId: string, projectId: string): DurableObjectStub<WorkspaceObject> {
  void projectId; // Task 4.3 routes a split project to its own object.
  return workspaceStub(env, workspaceId);
}

/** Where `userId` may upload a file for `issueId` (Task 2.3). Phase 1: the workspace object answers; Task 4.3 asks the issue's host. */
export function uploadTarget(env: Bindings, workspaceId: string, userId: string, issueId: string): Promise<UploadTarget> {
  return workspaceStub(env, workspaceId).uploadTarget(userId, issueId);
}

/**
 * The attachment `userId` may download, or null (Task 2.3). Phase 1: the workspace object answers; after
 * a split, Task 4.3 routes the lookup to the attachment's host.
 */
export function downloadTarget(env: Bindings, workspaceId: string, userId: string, attachmentId: string): Promise<DownloadTarget | null> {
  return workspaceStub(env, workspaceId).downloadTarget(userId, attachmentId);
}

/** Calls `fn` once per object that hosts part of the workspace. Phase 1: once, for the workspace object. */
export async function forEachHost<T>(
  env: Bindings,
  workspaceId: string,
  fn: (stub: DurableObjectStub<WorkspaceObject>, object: ObjectName) => Promise<T>,
): Promise<T[]> {
  return [await fn(workspaceStub(env, workspaceId), workspaceObjectName(workspaceId))];
}

// Search (Task 3.6). One RPC per host, merged here; with one host (Phase 3) the merge passes its page through.
// Structured pages merge by `updated_at DESC, id`, exactly; free-text pages by rank (lower first), which is
// approximate across hosts, since bm25 is relative to each object's index (Task 4.4); facets add their counts.
// bm25's statistics (document frequencies, lengths) also count issues the user cannot see, in projects of the
// same object: a weak, aggregate effect on the order of visible results that reveals no project, key or count.
// The cursor is opaque to the client: versioned base64url JSON holding one position per host still to read.

/** What a search or facets call answers instead of a page (a non-member, a bad cursor or field, the index building). */
export type SearchFailure = FacetRefusal;

/** One page as the search route answers it. `capped`: free-text paging stopped at the 500-result cap. */
export type SearchPage = { issues: SearchIssue[]; nextCursor: string | null; capped: boolean };

/** Hosts still to read, each from its position (null: from the start). A host not named is done. */
export type SearchPositions = Record<string, HostCursor | null>;

const SEARCH_CURSOR_VERSION = 1;
/** Longer cursors are refused unread (one host's position is under 100 characters). */
const SEARCH_CURSOR_MAX_LENGTH = 4_096;
const SEARCH_CURSOR_MAX_HOSTS = 64;
/** An `ObjectName` (`@filigree/sync`): a workspace id, or `<workspaceId>:<projectId>` after a split. */
const OBJECT_NAME = /^[A-Za-z0-9-]{1,64}(?::[A-Za-z0-9-]{1,64})?$/;

/** An empty positions map with no prototype, so no host name (`__proto__`) can reach a setter. */
const noPositions = (): SearchPositions => Object.create(null) as SearchPositions;

type WirePosition = null | { u: number; i: string } | { o: number };

/** The opaque cursor for `positions` (never empty: no hosts left means no cursor). */
export function encodeSearchCursor(positions: SearchPositions): string {
  const h = Object.create(null) as Record<string, WirePosition>;
  for (const [object, at] of Object.entries(positions)) {
    h[object] = at === null ? null : at.kind === "keyset" ? { u: at.updatedAt, i: at.id } : { o: at.offset };
  }
  const bytes = new TextEncoder().encode(JSON.stringify({ v: SEARCH_CURSOR_VERSION, h }));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/**
 * The positions in a cursor `encodeSearchCursor` made, or null for anything else: not base64url JSON, another
 * version, a host name that is not an `ObjectName`, a malformed position, an offset past SEARCH_MAX_OFFSET, keyset and offset positions mixed.
 */
export function decodeSearchCursor(cursor: string): SearchPositions | null {
  if (cursor.length === 0 || cursor.length > SEARCH_CURSOR_MAX_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor)) return null;
  let payload: unknown;
  try {
    const binary = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null) return null;
  const { v, h } = payload as { v?: unknown; h?: unknown };
  if (v !== SEARCH_CURSOR_VERSION || typeof h !== "object" || h === null || Array.isArray(h)) return null;
  const entries = Object.entries(h as Record<string, unknown>);
  if (entries.length === 0 || entries.length > SEARCH_CURSOR_MAX_HOSTS) return null;
  const positions = noPositions();
  const kinds = new Set<HostCursor["kind"]>();
  for (const [object, wire] of entries) {
    if (!OBJECT_NAME.test(object)) return null;
    if (wire === null) {
      positions[object] = null;
      continue;
    }
    if (typeof wire !== "object") return null;
    const w = wire as Record<string, unknown>;
    const keys = Object.keys(w).sort().join(",");
    const at: unknown = keys === "i,u" ? { kind: "keyset", updatedAt: w.u, id: w.i } : keys === "o" ? { kind: "offset", offset: w.o } : null;
    if (!isHostCursor(at)) return null;
    kinds.add(at.kind);
    positions[object] = at;
  }
  return kinds.size > 1 ? null : positions;
}

/** One host's page for the merge: the position it was read from and what it answered. */
export type HostPage = { object: string; from: HostCursor | null; page: HostSearchPage };

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Merges the hosts' pages into one page of at most SEARCH_PAGE_SIZE, taking a prefix of each host's page (a
 * k-way merge), and the positions to read from next. By rank, then id, when every host ranked; else newest
 * first (`updated_at DESC, id`), the hosts' own order for structured queries. A host whose page was full or not
 * all taken stays in `next`; a free-text host whose next offset would pass SEARCH_MAX_OFFSET stops there and
 * sets `capped`.
 */
export function mergeSearchPages(hosts: readonly HostPage[]): { issues: SearchIssue[]; next: SearchPositions; capped: boolean } {
  // An empty page has no ranks to give, so it does not decide the order.
  const ranked = hosts.some((h) => h.page.issues.length > 0) && hosts.every((h) => h.page.issues.length === 0 || h.page.ranks !== null);
  const taken = hosts.map(() => 0);
  const issues: SearchIssue[] = [];
  /** Whether host `a`'s next issue comes before host `b`'s. */
  const before = (a: number, b: number): boolean => {
    const x = hosts[a]!.page;
    const y = hosts[b]!.page;
    const i = x.issues[taken[a]!]!;
    const j = y.issues[taken[b]!]!;
    if (ranked) {
      const d = x.ranks![taken[a]!]! - y.ranks![taken[b]!]!;
      return d < 0 || (d === 0 && byId(i, j) < 0);
    }
    return i.updatedAt > j.updatedAt || (i.updatedAt === j.updatedAt && byId(i, j) < 0);
  };
  while (issues.length < SEARCH_PAGE_SIZE) {
    let best = -1;
    hosts.forEach((h, k) => {
      if (taken[k]! < h.page.issues.length && (best < 0 || before(k, best))) best = k;
    });
    if (best < 0) break;
    issues.push(hosts[best]!.page.issues[taken[best]!]!);
    taken[best]!++;
  }
  const next = noPositions();
  let capped = false;
  hosts.forEach(({ object, from, page }, k) => {
    const t = taken[k]!;
    if (t === page.issues.length && !page.full) return; // read to its end
    if (t === 0) {
      next[object] = from;
      return;
    }
    if (page.mode === "keyset") {
      const last = page.issues[t - 1]!;
      next[object] = { kind: "keyset", updatedAt: last.updatedAt, id: last.id };
      return;
    }
    const offset = (from?.kind === "offset" ? from.offset : 0) + t;
    if (offset > SEARCH_MAX_OFFSET) capped = true;
    else next[object] = { kind: "offset", offset };
  });
  return { issues, next, capped };
}

/** Adds the hosts' counts per id; most first, then by id. */
export function mergeFacetCounts(lists: readonly (readonly FacetCount[])[]): FacetCount[] {
  const sums = new Map<string, number>();
  for (const list of lists) for (const { id, count } of list) sums.set(id, (sums.get(id) ?? 0) + count);
  return sortCounts([...sums].map(([id, count]) => ({ id, count })));
}

/** The answer when any host refused: a non-member or a bad input first, else the least-built index's progress. */
function refusalOf(answers: readonly object[]): SearchFailure | null {
  const refusals = answers.filter((a): a is SearchFailure => "error" in a);
  if (refusals.length === 0) return null;
  const hard = refusals.find((r) => r.error !== "index_building");
  if (hard !== undefined) return hard;
  return { error: "index_building", progress: Math.min(...refusals.map((r) => (r.error === "index_building" ? r.progress : 1))) };
}

/**
 * One page of a search across the workspace's hosts (`GET /api/w/:id/search`; MCP `search_issues`, Task 3.10):
 * the projects asked for (`null`: all the actor can see), `cursor` the previous page's `nextCursor`. `bad_cursor`
 * for a cursor that is malformed, names a host this workspace does not have, or does not fit the query.
 */
export async function searchAcrossProjects(
  env: Bindings,
  workspaceId: string,
  actor: Actor,
  ast: QueryNode,
  opts: { projectIds: string[] | null; cursor: string | null; archived?: "only" },
): Promise<SearchPage | SearchFailure> {
  const start = opts.cursor === null ? null : decodeSearchCursor(opts.cursor);
  if (opts.cursor !== null && start === null) return { error: "bad_cursor" };
  const seen = new Set<string>();
  const answers = await forEachHost(env, workspaceId, async (stub, object) => {
    seen.add(object);
    if (start !== null && !Object.hasOwn(start, object)) return null; // read to its end
    const from = start?.[object] ?? null;
    const page = (await stub.search(actor, ast, {
      projectIds: opts.projectIds,
      cursor: from,
      ...(opts.archived === undefined ? {} : { archived: opts.archived }),
    })) as HostSearchPage | SearchRefusal;
    return { object, from, page };
  });
  if (start !== null && Object.keys(start).some((object) => !seen.has(object))) return { error: "bad_cursor" };
  const read = answers.filter((a) => a !== null);
  const refusal = refusalOf(read.map((a) => a.page));
  if (refusal !== null) return refusal;
  const { issues, next, capped } = mergeSearchPages(read as HostPage[]);
  return { issues, nextCursor: Object.keys(next).length > 0 ? encodeSearchCursor(next) : null, capped };
}

/** The search's counts per value of `field` across the workspace's hosts (`GET /api/w/:id/facets`). */
export async function facetsAcrossProjects(
  env: Bindings,
  workspaceId: string,
  actor: Actor,
  ast: QueryNode,
  opts: { projectIds: string[] | null; field: FacetField },
): Promise<{ counts: FacetCount[] } | SearchFailure> {
  const answers = await forEachHost(env, workspaceId, async (stub) => (await stub.facets(actor, ast, opts)) as { counts: FacetCount[] } | FacetRefusal);
  const refusal = refusalOf(answers);
  if (refusal !== null) return refusal;
  return { counts: mergeFacetCounts(answers.map((a) => (a as { counts: FacetCount[] }).counts)) };
}

// MCP (Task 3.10). Phase 3 has one host, so each read is the workspace object's answer and a move is one RPC. Task 4.3
// asks the issue's host for `issueByKey` and merges the lists across hosts.

/**
 * Moves an issue to another project (`issue.move`, decision 0004): `tx` holds that one op, in workspace scope. With
 * one host this is a single atomic RPC; Task 4.3 runs it across the two projects' hosts (and its Workflow path lifts
 * `ISSUE_MOVE_MAX_CHILDREN`).
 */
export function moveIssue(env: Bindings, workspaceId: string, actor: Actor, tx: Transaction, opts: SubmitOptions = {}): Promise<ApplyResult> {
  return workspaceStub(env, workspaceId).submit(actor, tx, opts);
}

export function issueByKey(env: Bindings, workspaceId: string, userId: string, key: string, opts: IssueByKeyOptions = {}): Promise<IssueDetail | ReadRefusal> {
  return workspaceStub(env, workspaceId).issueByKey(userId, key, opts);
}

/** Task 4.1: on-demand issue detail and paged comments/activity. Task 4.3 routes to the project's host. */
export function issueHistory(
  env: Bindings,
  workspaceId: string,
  userId: string,
  key: string,
  opts: IssueHistoryOptions = {},
): Promise<IssueHistoryPage | ReadRefusal> {
  return workspaceStub(env, workspaceId).issueHistory(userId, key, opts);
}

export function lookup(env: Bindings, workspaceId: string, userId: string, q: Lookup): Promise<Resolved | ReadRefusal> {
  return workspaceStub(env, workspaceId).lookup(userId, q);
}

export function listProjects(env: Bindings, workspaceId: string, userId: string, cursor: string | null): Promise<ListPage<ProjectView> | ReadRefusal> {
  return workspaceStub(env, workspaceId).listProjects(userId, cursor);
}

export function listLabels(env: Bindings, workspaceId: string, userId: string, cursor: string | null): Promise<ListPage<LabelRef> | ReadRefusal> {
  return workspaceStub(env, workspaceId).listLabels(userId, cursor);
}

export function listMembers(env: Bindings, workspaceId: string, userId: string, cursor: string | null): Promise<ListPage<MemberView> | ReadRefusal> {
  return workspaceStub(env, workspaceId).listMembers(userId, cursor);
}

export function listWorkflowStates(
  env: Bindings,
  workspaceId: string,
  userId: string,
  projectKey: string | null,
  cursor: string | null,
): Promise<ListPage<StateView> | ReadRefusal> {
  return workspaceStub(env, workspaceId).listWorkflowStates(userId, projectKey, cursor);
}

/** Task 4.2: runs one housekeeping step on every host of `workspaceId`. */
export function housekeepWorkspace(env: Bindings, workspaceId: string, now: number): Promise<unknown[]> {
  return forEachHost(env, workspaceId, (stub) => stub.housekeep({ now }));
}

/** Task 4.2: which of `attachmentIds` are still live in any host of `workspaceId` (for R2 orphan cleanup). */
export async function liveAttachmentIdsAcrossProjects(env: Bindings, workspaceId: string, attachmentIds: string[]): Promise<Set<string>> {
  if (attachmentIds.length === 0) return new Set();
  const lists = await forEachHost(env, workspaceId, (stub) => stub.liveAttachmentIds(attachmentIds));
  return new Set(lists.flat());
}
