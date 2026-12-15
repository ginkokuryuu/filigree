// Task 3.6: the search API and facets. `GET /api/w/:id/search` and `GET /api/w/:id/facets` go through
// `cross-project.ts` (`searchAcrossProjects`, `facetsAcrossProjects`) to the object's `search` and `facets` RPCs,
// which resolve the query against the object's own tables, keep to the projects the actor can see and run the
// Task 3.4 SQL. Structured queries page by keyset, free text by offset up to the 500-result cap.
import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { compileToPredicate, parseQuery, QUERY_MAX_LENGTH, QUERY_MAX_TERMS, resolveQuery, SEARCH_PAGE_SIZE, worstCaseCost, type FacetField, type QueryNode } from "@filigree/query";
import { PROTOCOL_HEADER, PROTOCOL_VERSION, type Actor, type Op, type Transaction } from "@filigree/sync";
import { describe, expect, it } from "vitest";
import {
  decodeSearchCursor,
  encodeSearchCursor,
  facetsAcrossProjects,
  mergeFacetCounts,
  mergeSearchPages,
  searchAcrossProjects,
  workspaceStub,
  type SearchPage,
} from "../src/workspace/cross-project";
import { migrate } from "../src/workspace/migrate";
import { WORKSPACE_MIGRATIONS } from "../src/workspace/schema";
import {
  resolvedRefusal,
  SERVER_SEARCH_MAX_COSTLY_CLAUSES,
  SERVER_SEARCH_MAX_TERMS,
  SERVER_SEARCH_MIN_PREFIX,
  type FacetCount,
  type HostCursor,
  type HostSearchPage,
  type SearchIssue,
} from "../src/workspace/search";
import { addMember, addProject, createWorkspace, okSubmit, ORIGIN, signIn, undoV9, type Stub } from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const as = (userId: string): Actor => ({ userId, via: null });
const tx = (projectId: string, ...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });

type Ws = { owner: string; cookie: string; workspaceId: string; projectId: string; stub: Stub };

async function setup(): Promise<Ws> {
  const owner = uid("owner");
  const { workspaceId, projectId } = await createWorkspace(owner);
  const { cookie } = await signIn(owner);
  return { owner, cookie, workspaceId, projectId, stub: workspaceStub(env, workspaceId) };
}

type NewIssue = {
  title: string;
  description?: string;
  updatedAt?: number;
  projectId?: string;
  archived?: boolean;
  labels?: string[];
};

/**
 * Issues written straight into the object's tables (the v9 triggers index them), numbered on from the project's
 * highest, in the project's Todo state. Returns their ids in order.
 */
async function insertIssues(ws: Ws, issues: NewIssue[]): Promise<string[]> {
  return runInDurableObject(ws.stub, (_i, state) => {
    const sql = state.storage.sql;
    return issues.map((it) => {
      const projectId = it.projectId ?? ws.projectId;
      const number = sql.exec<{ n: number }>("SELECT COALESCE(MAX(number), 0) + 1 AS n FROM issues WHERE project_id = ?", projectId).one().n;
      const stateId = sql.exec<{ id: string }>("SELECT id FROM workflow_states WHERE project_id = ? ORDER BY name = 'Todo' DESC, position LIMIT 1", projectId).one().id;
      const id = crypto.randomUUID();
      const at = it.updatedAt ?? 1_000;
      sql.exec(
        `INSERT INTO issues (id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at, priority, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, 0, ?)`,
        id,
        projectId,
        number,
        it.title,
        it.description ?? "",
        stateId,
        ws.owner,
        at,
        at,
        it.archived ? at : null,
      );
      for (const labelId of it.labels ?? []) sql.exec("INSERT INTO issue_labels (issue_id, label_id, project_id) VALUES (?, ?, ?)", id, labelId, projectId);
      return id;
    });
  });
}

async function insertLabel(ws: Ws, name: string): Promise<string> {
  const id = crypto.randomUUID();
  await runInDurableObject(ws.stub, (_i, state) => {
    state.storage.sql.exec("INSERT INTO labels (id, name, color, archived_at) VALUES (?, ?, 'blue', NULL)", id, name);
  });
  return id;
}

function ast(q: string): QueryNode {
  const parsed = parseQuery(q);
  if (!parsed.ok) throw new Error(`${q}: ${parsed.error.message}`);
  return parsed.ast;
}

/** A GET as the web app sends it: the session cookie and the protocol header. */
function get(ws: Ws, path: string, params: Record<string, string>, cookie: string | null = ws.cookie): Promise<Response> {
  const url = new URL(`${ORIGIN}/api/w/${ws.workspaceId}/${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const headers: Record<string, string> = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
  if (cookie !== null) headers.cookie = cookie;
  return exports.default.fetch(new Request(url, { headers }));
}

async function searchPage(ws: Ws, q: string, cursor?: string, cookie?: string): Promise<SearchPage> {
  const res = await get(ws, "search", { q, ...(cursor === undefined ? {} : { cursor }) }, cookie);
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json();
}

/** Every page of a search through the route: the issues of each page and the last page's `capped`. */
async function allPages(ws: Ws, q: string, cookie?: string): Promise<{ pages: SearchIssue[][]; capped: boolean }> {
  const pages: SearchIssue[][] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await searchPage(ws, q, cursor, cookie);
    pages.push(page.issues);
    if (page.nextCursor === null) return { pages, capped: page.capped };
    expect(page.capped).toBe(false);
    cursor = page.nextCursor;
    expect(pages.length).toBeLessThan(20);
  }
}

const ids = (issues: readonly { id: string }[]) => issues.map((i) => i.id);

/** Remigrates the object from v8, as a deploy finds it: the index is empty and the backfill pending. */
async function remigrate(stub: Stub): Promise<void> {
  await runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    undoV9(sql);
    sql.exec("UPDATE meta SET value = '8' WHERE key = 'schema_version'");
    migrate(state.storage, WORKSPACE_MIGRATIONS);
  });
}

describe("search API", () => {
  it("structured queries page by keyset, newest first, with each issue's key", async () => {
    const ws = await setup();
    // 120 issues, updated at 60 distinct times (so ties are broken by id).
    const made = await insertIssues(ws, Array.from({ length: 120 }, (_, i) => ({ title: `Issue ${i}`, updatedAt: 10_000 + (i % 60) })));
    const { pages, capped } = await allPages(ws, "state: Todo");
    expect(pages.map((p) => p.length)).toEqual([50, 50, 20]);
    expect(capped).toBe(false);
    const all = pages.flat();
    expect(new Set(ids(all)).size).toBe(120);
    expect(new Set(ids(all))).toEqual(new Set(made));
    const sorted = [...all].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    expect(ids(all)).toEqual(ids(sorted));
    for (const issue of all) expect(issue.key).toBe(`WEB-${issue.number}`);
    expect(all[0]).toMatchObject({ projectId: ws.projectId, deletedAt: null, archivedAt: null });

    // An edit between pages moves the issue to the front; the keyset neither repeats nor skips the others.
    const first = await searchPage(ws, "state: Todo");
    const moved = first.issues[10]!;
    await runInDurableObject(ws.stub, (_i, state) => {
      state.storage.sql.exec("UPDATE issues SET updated_at = 99999 WHERE id = ?", moved.id);
    });
    const second = await searchPage(ws, "state: Todo", first.nextCursor!);
    expect(ids(second.issues)).not.toContain(moved.id);
    expect(ids(second.issues).some((id) => ids(first.issues).includes(id))).toBe(false);
  });

  it("free-text queries page by offset and stop at the 500-result cap", async () => {
    const ws = await setup();
    await insertIssues(ws, Array.from({ length: 120 }, (_, i) => ({ title: `Widget ${i}`, description: i % 3 === 0 ? "widget widget" : "" })));
    await insertIssues(ws, Array.from({ length: 10 }, (_, i) => ({ title: `Gadget ${i}` })));
    const { pages, capped } = await allPages(ws, "widget");
    expect(pages.map((p) => p.length)).toEqual([50, 50, 20]);
    expect(capped).toBe(false);
    expect(new Set(ids(pages.flat())).size).toBe(120);
    // Ranked: the issues that say "widget" three times come first.
    expect(pages[0]!.slice(0, 40).every((i) => Number(i.title.split(" ")[1]) % 3 === 0)).toBe(true);
    // Free text only under `not` (no rank) still pages by offset, newest first.
    const negated = await allPages(ws, "-widget");
    expect(negated.pages.map((p) => p.length)).toEqual([10]);

    // 520 matches: 10 pages of 50, then `capped` and no cursor.
    const big = await setup();
    await insertIssues(big, Array.from({ length: 520 }, (_, i) => ({ title: `Sprocket ${i}`, updatedAt: i })));
    const capping = await allPages(big, "sprocket");
    expect(capping.pages).toHaveLength(10);
    expect(capping.pages.every((p) => p.length === SEARCH_PAGE_SIZE)).toBe(true);
    expect(new Set(ids(capping.pages.flat())).size).toBe(500);
    expect(capping.capped).toBe(true);
  });

  it("archived=only finds the archived matches behind more than 50 live ones, page by page (Task 3.7)", async () => {
    const ws = await setup();
    // 60 live matches, all newer than the archived ones, so a plain search's first page holds no archived issue.
    await insertIssues(ws, Array.from({ length: 60 }, (_, i) => ({ title: `Widget live ${i}`, updatedAt: 10_000 + i })));
    const archived = await insertIssues(ws, Array.from({ length: 55 }, (_, i) => ({ title: `Widget old ${i}`, updatedAt: 100 + i, archived: true })));
    // An archived project's live issue counts as archived too.
    const shelf = await addProject(ws.workspaceId, "SHELF", "workspace");
    const [shelved] = await insertIssues(ws, [{ title: "Widget shelved", projectId: shelf, updatedAt: 50 }]);
    await runInDurableObject(ws.stub, (_i, state) => void state.storage.sql.exec("UPDATE projects SET archived_at = 1 WHERE id = ?", shelf));
    const plain = await searchPage(ws, "state: Todo");
    expect(plain.issues.some((i) => i.archivedAt !== null)).toBe(false);

    const pagesOf = async (q: string) => {
      const pages: SearchIssue[][] = [];
      let cursor: string | undefined;
      for (;;) {
        const res = await get(ws, "search", { q, archived: "only", ...(cursor === undefined ? {} : { cursor }) });
        expect(res.status, await res.clone().text()).toBe(200);
        const page = (await res.json()) as SearchPage;
        pages.push(page.issues);
        if (page.nextCursor === null) return pages;
        cursor = page.nextCursor;
      }
    };
    // Free text (offset paging) and a structured query (keyset paging): the same 56, in two pages.
    for (const q of ["widget", "state: Todo"]) {
      const pages = await pagesOf(q);
      expect(pages.map((p) => p.length), q).toEqual([50, 6]);
      expect(new Set(ids(pages.flat())), q).toEqual(new Set([...archived, shelved!]));
    }
    // Any other value is refused; leaving it out is the search as before.
    expect((await get(ws, "search", { q: "widget", archived: "yes" })).status).toBe(400);
    expect(await (await get(ws, "search", { q: "widget", archived: "" })).json()).toEqual({ error: "bad_archived" });
  });

  it("only visible projects are searched", async () => {
    const ws = await setup();
    const stranger = uid("member");
    const insider = uid("member");
    const strangerCookie = await addMember(ws.workspaceId, stranger);
    const insiderCookie = await addMember(ws.workspaceId, insider);
    const secret = await addProject(ws.workspaceId, "SECRET", "private", [insider]);
    const [open] = await insertIssues(ws, [{ title: "Shared widget" }]);
    const [hidden] = await insertIssues(ws, [{ title: "Hidden widget", projectId: secret }]);
    for (const q of ["widget", "", "state: Todo"]) {
      expect(ids((await searchPage(ws, q, undefined, strangerCookie)).issues), q).toEqual([open]);
      expect(new Set(ids((await searchPage(ws, q, undefined, insiderCookie)).issues)), q).toEqual(new Set([open, hidden]));
      expect(new Set(ids((await searchPage(ws, q)).issues)), q).toEqual(new Set([open, hidden])); // the owner
    }
    const hiddenIssue = (await searchPage(ws, "hidden", undefined, insiderCookie)).issues[0]!;
    expect(hiddenIssue.key).toBe("SECRET-1");
    // Facets too.
    const facets = await facetsAcrossProjects(env, ws.workspaceId, as(stranger), ast(""), { projectIds: null, field: "priority" });
    expect(facets).toEqual({ counts: [{ id: "0", count: 1 }] });
  });

  it("a project the actor cannot see gives no results, not an error", async () => {
    const ws = await setup();
    const stranger = uid("member");
    const strangerCookie = await addMember(ws.workspaceId, stranger);
    const secret = await addProject(ws.workspaceId, "SECRET", "private", []);
    await insertIssues(ws, [{ title: "Hidden widget", projectId: secret }, { title: "Open widget" }]);
    const actor = as(stranger);
    // An explicit list naming it is intersected away: an empty result.
    for (const q of ["", "widget", "state: Todo"]) {
      expect(await searchAcrossProjects(env, ws.workspaceId, actor, ast(q), { projectIds: [secret], cursor: null })).toEqual({ issues: [], nextCursor: null, capped: false });
      expect(await facetsAcrossProjects(env, ws.workspaceId, actor, ast(q), { projectIds: [secret], field: "state" })).toEqual({ counts: [] });
    }
    // Named in the query: the same answer as a project that does not exist (200, empty).
    for (const q of ["project: SECRET", "SECRET-1", "project: NOPE"]) {
      const res = await get(ws, "search", { q }, strangerCookie);
      expect(res.status, q).toBe(200);
      expect(((await res.json()) as SearchPage).issues, q).toEqual([]);
    }
    const facets = await get(ws, "facets", { q: "project: SECRET", field: "state" }, strangerCookie);
    expect(facets.status).toBe(200);
    expect(await facets.json()).toEqual({ counts: [] });
  });

  it("a parse error answers 400 with its offset", async () => {
    const ws = await setup();
    for (const path of ["search", "facets"]) {
      const res = await get(ws, path, { q: "state: Todo (login", field: "state" });
      expect(res.status, path).toBe(400);
      const body = (await res.json()) as { error: { message: string; offset: number } };
      expect(body.error.message, path).toEqual(expect.any(String));
      expect(body.error.offset, path).toBe(18); // the end, where the ")" is missing
    }
  });

  it("a query over the size caps answers 400 with its offset; one at the caps runs", async () => {
    const ws = await setup();
    await insertIssues(ws, [{ title: "Widget" }]);
    const terms = (n: number) => Array.from({ length: n }, (_, i) => `-state: s${i}`).join(" ");
    // The parser's cap (32, client and server alike) is a parse error at the extra term; the server's own, lower
    // term cap answers 400 at offset 0 for anything between the two.
    const atTerms = terms(SERVER_SEARCH_MAX_TERMS);
    const parserCap = terms(QUERY_MAX_TERMS);
    expect(parseQuery(parserCap).ok).toBe(true);
    for (const path of ["search", "facets"]) {
      for (const q of [terms(SERVER_SEARCH_MAX_TERMS + 1), parserCap]) {
        const res = await get(ws, path, { q, field: "state" });
        expect(res.status, `${path} ${q.length}`).toBe(400);
        expect(await res.json()).toEqual({ error: { message: `Server search allows at most ${SERVER_SEARCH_MAX_TERMS} terms`, offset: 0 } });
      }
    }
    expect(await ws.stub.search(as(ws.owner), ast(parserCap), { projectIds: null, cursor: null })).toMatchObject({ error: "too_costly", offset: 0 });
    const overTerms = `${parserCap} widget`;
    const atLength = `widget${" ".repeat(QUERY_MAX_LENGTH - "widget".length)}`;
    for (const path of ["search", "facets"]) {
      for (const [q, offset] of [
        [overTerms, overTerms.lastIndexOf("widget")],
        [`${atLength} `, QUERY_MAX_LENGTH],
      ] as const) {
        const res = await get(ws, path, { q, field: "state" });
        expect(res.status, path).toBe(400);
        expect(((await res.json()) as { error: { offset: number } }).error.offset, path).toBe(offset);
      }
      for (const q of [atTerms, atLength]) expect((await get(ws, path, { q, field: "state" })).status, `${path} at the cap`).toBe(200);
    }
    expect(ids((await searchPage(ws, atTerms)).issues)).toHaveLength(1);
    expect(ids((await searchPage(ws, atLength)).issues)).toHaveLength(1);
  });

  it("the guard counts what the query compiles to, as if every label and project key existed", () => {
    // The counting rules themselves are tested next to the compiler (packages/query compile-sql.test.ts).
    const count = (q: string) => worstCaseCost(ast(q));
    expect(count("widget login state: Todo priority: high")).toBe(0); // top-level free text ranks through the join
    expect(count("-label: bug, ui")).toBe(1); // one value list
    expect(count("label: bug, empty")).toBe(2); // the list and the no-labels lookup
    expect(count("WEB-1*")).toBe(1); // a key term, wherever it is
    expect(count("NOSUCH-1 crash")).toBe(1); // counted as if NOSUCH existed: the same answer for every caller
    expect(count("-(cache sync login)")).toBe(1);
    expect(count("(state: Todo or label: bug) -(widget gadget) login")).toBe(2);
  });

  it("server search takes at most SERVER_SEARCH_MAX_COSTLY_CLAUSES costly clauses: one more answers 400 at offset 0, before and in the object", async () => {
    const ws = await setup();
    const bug = await insertLabel(ws, "Bug");
    await insertIssues(ws, [{ title: "Widget", labels: [bug] }]);
    const max = SERVER_SEARCH_MAX_COSTLY_CLAUSES;
    const message = `Server search allows at most ${max} label filters, issue keys or negated/alternative text terms`;
    // One costly clause each; every one matches the issue (no other label, no "gadget" or "sprocket").
    const units = ["label: bug", "-gadget", "-label: ui", "-(sprocket cog)", "-label: docs"];
    const of = (n: number) => `${units.slice(0, n).join(" ")} widget`;
    expect(worstCaseCost(ast(of(max)))).toBe(max);
    expect(worstCaseCost(ast(of(max + 1)))).toBe(max + 1);
    // Also: negated words, repeated key terms, and `label: x, empty` (two each).
    const over = [
      of(max + 1),
      Array.from({ length: max + 1 }, (_, i) => `-w${i}`).join(" "),
      Array.from({ length: max + 1 }, () => "WEB-1*").join(" "),
      `label: bug, empty ${units.slice(1, max).join(" ")}`,
    ];
    for (const q of over) expect(worstCaseCost(ast(q)), q).toBe(max + 1);
    const keysAtCap = Array.from({ length: max }, () => "WEB-1*").join(" ");
    for (const path of ["search", "facets"]) {
      for (const q of over) {
        const res = await get(ws, path, { q, field: "state" });
        expect(res.status, `${path} ${q}`).toBe(400);
        expect(await res.json(), `${path} ${q}`).toEqual({ error: { message, offset: 0 } });
      }
      for (const q of [of(max), keysAtCap]) expect((await get(ws, path, { q, field: "state" })).status, `${path} at the cap: ${q}`).toBe(200);
    }
    expect(ids((await searchPage(ws, of(max))).issues)).toHaveLength(1);
    expect(ids((await searchPage(ws, keysAtCap)).issues)).toHaveLength(1);
    // The object refuses too (the path MCP takes), before compiling anything.
    const actor = as(ws.owner);
    const refusal = { error: "too_costly", message, offset: 0 };
    expect(await ws.stub.search(actor, ast(over[0]!), { projectIds: null, cursor: null })).toEqual(refusal);
    expect(await ws.stub.facets(actor, ast(over[1]!), { projectIds: null, field: "label" })).toEqual(refusal);
    expect(await searchAcrossProjects(env, ws.workspaceId, actor, ast(over[0]!), { projectIds: null, cursor: null })).toEqual(refusal);
    // The client compiler has no such cap: the same query compiles for the local store.
    expect(compileToPredicate(resolveQuery(ast(over[0]!), { me: ws.owner, now: Date.now(), projectsByKey: new Map(), membersByName: new Map(), statesByName: new Map(), labelsByName: new Map() }), { tokensOf: () => ({ title: [], description: [], all: new Set() }), includeArchived: false })).toBeTypeOf("function");
  });

  it("a structured clause that resolves to nothing hides no costly clause (final review C-I1)", async () => {
    const ws = await setup();
    await insertIssues(ws, [{ title: "Widget" }]);
    const message = `Server search allows at most ${SERVER_SEARCH_MAX_COSTLY_CLAUSES} label filters, issue keys or negated/alternative text terms`;
    // The review's shapes: an unknown project, state or member, or a range reversed at some `now`, used to fold the
    // group's lookups out of the count.
    for (const q of ["(project: NOPE -label: a -label: b -label: c) or widget", "-(state: Nosuch -label: a -label: b -label: c)", "(created: now-30d..now-1m label: a label: b label: c) or x"]) {
      expect(worstCaseCost(ast(q)), q).toBeGreaterThan(SERVER_SEARCH_MAX_COSTLY_CLAUSES);
      const res = await get(ws, "search", { q });
      expect(res.status, q).toBe(400);
      expect(await res.json(), q).toEqual({ error: { message, offset: 0 } });
    }
    // The host counts the resolved query itself too, the exact count of what it would run.
    const resolved = resolveQuery(ast("-label: a -label: b -label: c"), { me: "u", now: 0, projectsByKey: new Map(), membersByName: new Map(), statesByName: new Map(), labelsByName: new Map([["a", "la"], ["b", "lb"], ["c", "lc"]]) });
    expect(resolvedRefusal(resolved)).toEqual({ error: "too_costly", message, offset: 0 });
    expect(resolvedRefusal(resolveQuery(ast("-label: a -label: zz"), { me: "u", now: 0, projectsByKey: new Map(), membersByName: new Map(), statesByName: new Map(), labelsByName: new Map([["a", "la"]]) }))).toBeNull();
  });

  it(`server search needs ${SERVER_SEARCH_MIN_PREFIX} characters before a prefix *, before and in the object (final review C-I2)`, async () => {
    const ws = await setup();
    await insertIssues(ws, [{ title: "Important widget" }]);
    for (const [q, term] of [["imp*", "imp*"], ["widget -a*", "a*"], ["(x or wid-get*)", "wid-get*"], ["éèà*", "éèà*"]] as const) {
      const message = `Server search needs at least ${SERVER_SEARCH_MIN_PREFIX} characters before * (in "${term}")`;
      for (const path of ["search", "facets"]) {
        const res = await get(ws, path, { q, field: "state" });
        expect(res.status, `${path} ${q}`).toBe(400);
        expect(await res.json(), `${path} ${q}`).toEqual({ error: { message, offset: 0 } });
      }
      expect(await ws.stub.search(as(ws.owner), ast(q), { projectIds: null, cursor: null }), q).toEqual({ error: "too_costly", message, offset: 0 });
    }
    // Four characters, a whole word, and an issue-key prefix (a costly clause of its own) run.
    expect(ids((await searchPage(ws, "impo*")).issues)).toHaveLength(1);
    expect(ids((await searchPage(ws, "éèàù*")).issues)).toHaveLength(0);
    expect(ids((await searchPage(ws, "widget im")).issues)).toHaveLength(0);
    for (const q of ["WEB-1*", "w-1*"]) expect((await get(ws, "search", { q })).status, q).toBe(200);
  });

  it("a bad cursor answers 400", async () => {
    const ws = await setup();
    await insertIssues(ws, Array.from({ length: 60 }, (_, i) => ({ title: `Widget ${i}`, updatedAt: i })));
    const keyset = (await searchPage(ws, "")).nextCursor!;
    const offset = (await searchPage(ws, "widget")).nextCursor!;
    const object = Object.keys(decodeSearchCursor(keyset)!)[0]!;
    const forgedJson = (json: string) => btoa(json).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    const forged = (payload: unknown) => forgedJson(JSON.stringify(payload));
    const bad: [string, string][] = [
      ["", "garbage"],
      ["", "!!!"],
      ["", forged({ v: 2, h: { [object]: null } })], // another version
      ["", forged({ v: 1, h: { [object]: { o: 51.5 } } })],
      ["", forged({ v: 1, h: { [object]: { o: 500 } } })], // past the cap
      ["", forged({ v: 1, h: { [object]: { u: "x", i: "y" } } })],
      ["", forged({ v: 1, h: { "workspace:someone-else": null } })], // a host this workspace does not have
      ["", forged({ v: 1, h: { [object]: { u: 1, i: "a" }, other: { o: 0 } } })], // mixed kinds
      ["", "x".repeat(5_000)],
      ["", forgedJson('{"v":1,"h":{"__proto__":null}}')], // not a host name (and no prototype setter)
      ["", forgedJson(`{"v":1,"h":{"__proto__":null,"${object}":null}}`)],
      ["", forged({ v: 1, h: { "not a host": null } })],
      ["widget", keyset], // a keyset cursor for a free-text query
      ["", offset], // an offset cursor for a structured one
    ];
    for (const [q, cursor] of bad) {
      const res = await get(ws, "search", { q, cursor });
      expect(res.status, `${q} ${cursor.slice(0, 40)}`).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_cursor" });
    }
    // The good ones still work, and an encoded cursor round-trips.
    expect((await searchPage(ws, "", keyset)).issues).toHaveLength(10);
    expect((await searchPage(ws, "widget", offset)).issues).toHaveLength(10);
    expect(encodeSearchCursor(decodeSearchCursor(keyset)!)).toBe(keyset);
    // An empty `cursor=` is the first page, not a bad cursor.
    const first = await searchPage(ws, "");
    expect(await searchPage(ws, "", "")).toEqual(first);
  });

  it("deleted issue leaves server search", async () => {
    const ws = await setup();
    const issueId = crypto.randomUUID();
    const archivedId = crypto.randomUUID();
    await okSubmit(
      ws.stub,
      as(ws.owner),
      tx(
        ws.projectId,
        { kind: "issue.create", issueId, projectId: ws.projectId, title: "Doomed widget" },
        { kind: "issue.create", issueId: archivedId, projectId: ws.projectId, title: "Archived widget" },
      ),
    );
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.archive", issueId: archivedId, archived: true }));
    // Archived issues are included: this is the "Include archived" path.
    for (const q of ["widget", "", "state: Todo"]) expect(new Set(ids((await searchPage(ws, q)).issues)), q).toEqual(new Set([issueId, archivedId]));
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.delete", issueId }));
    for (const q of ["widget", "doomed", "", "state: Todo", "WEB-1"]) expect(ids((await searchPage(ws, q)).issues), q).not.toContain(issueId);
    expect(ids((await searchPage(ws, "widget")).issues)).toEqual([archivedId]);
    const facets = (await (await get(ws, "facets", { q: "", field: "state" })).json()) as { counts: FacetCount[] };
    expect(facets.counts.reduce((n, c) => n + c.count, 0)).toBe(1);
  });

  it("free-text server search during the backfill answers index_building", async () => {
    const ws = await setup();
    await insertIssues(ws, Array.from({ length: 20 }, (_, i) => ({ title: `Gamma ${i}` })));
    await remigrate(ws.stub);
    for (const q of ["gamma", "-gamma", "WEB-3", "state: Todo gamma"]) {
      for (const path of ["search", "facets"]) {
        const res = await get(ws, path, { q, field: "state" });
        expect(res.status, `${path} ${q}`).toBe(503);
        expect(await res.json(), `${path} ${q}`).toEqual({ error: "index_building", progress: 0 });
      }
    }
    // A structured query still answers.
    expect((await searchPage(ws, "state: Todo")).issues).toHaveLength(20);
    expect((await searchPage(ws, "")).issues).toHaveLength(20);
    expect((await get(ws, "facets", { q: "state: Todo", field: "assignee" })).status).toBe(200);
  });

  it("facets count an issue under both of its labels and count none", async () => {
    const ws = await setup();
    const bug = await insertLabel(ws, "Bug");
    const ui = await insertLabel(ws, "UI");
    await insertIssues(ws, [
      { title: "Two labels", labels: [bug, ui] },
      { title: "One label", labels: [bug] },
      { title: "No labels" },
      { title: "Archived, no labels", archived: true },
    ]);
    const facets = async (q: string, field: string) => {
      const res = await get(ws, "facets", { q, field });
      expect(res.status, `${field} ${q}`).toBe(200);
      return ((await res.json()) as { counts: FacetCount[] }).counts;
    };
    // Most first, then by id.
    expect(await facets("", "label")).toEqual([
      { id: bug, count: 2 },
      { id: "none", count: 2 },
      { id: ui, count: 1 },
    ].sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : 1)));
    expect(await facets("", "assignee")).toEqual([{ id: "none", count: 4 }]);
    expect(await facets("", "priority")).toEqual([{ id: "0", count: 4 }]);
    expect(await facets("no", "label")).toEqual([{ id: "none", count: 2 }]);
    expect(await facets("label: bug", "label")).toEqual([{ id: bug, count: 2 }, { id: ui, count: 1 }]);
    const states = await facets("", "state");
    expect(states).toHaveLength(1);
    expect(states[0]!.count).toBe(4);
    // An unknown field is a 400.
    for (const field of ["", "title", "project"]) {
      const res = await get(ws, "facets", { q: "", field });
      expect(res.status, field).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_field" });
    }
  });

  it("search and facets are split-equivalent", async () => {
    const ws = await setup();
    const api = await addProject(ws.workspaceId, "API", "workspace");
    const bug = await insertLabel(ws, "Bug");
    const words = ["widget", "gadget", "sprocket widget", "widget widget gadget"];
    for (const projectId of [ws.projectId, api]) {
      await insertIssues(
        ws,
        Array.from({ length: 70 }, (_, i) => ({
          projectId,
          title: `${words[i % words.length]} ${i}`,
          description: i % 5 === 0 ? "widget" : "",
          updatedAt: 1_000 + ((i * 7) % 45),
          archived: i % 11 === 0,
          labels: i % 3 === 0 ? [bug] : [],
        })),
      );
    }
    const both = [ws.projectId, api];
    const actor = as(ws.owner);
    for (const q of ["", "widget", "-widget", "gadget or label: bug", "state: Todo", "label: bug widget", "WEB-3", "API-1*", "widget sprocket"]) {
      // Every page through cross-project.ts for {WEB, API} ...
      const together: string[][] = [];
      let cursor: string | null = null;
      do {
        const page = await searchAcrossProjects(env, ws.workspaceId, actor, ast(q), { projectIds: both, cursor });
        if ("error" in page) throw new Error(`${q}: ${page.error}`);
        together.push(ids(page.issues));
        cursor = page.nextCursor;
      } while (cursor !== null);
      // ... equals the merge of the pages for {WEB} and for {API}, as if each were its own host.
      const apart: string[][] = [];
      let next: Record<string, HostCursor | null> = { web: null, api: null };
      const projectOf: Record<string, string> = { web: ws.projectId, api };
      while (Object.keys(next).length > 0) {
        const hosts: { object: string; from: HostCursor | null; page: HostSearchPage }[] = [];
        for (const [object, from] of Object.entries(next)) {
          const page = await ws.stub.search(actor, ast(q), { projectIds: [projectOf[object]!], cursor: from });
          if ("error" in page) throw new Error(`${q}: ${page.error}`);
          hosts.push({ object, from, page: page as HostSearchPage });
        }
        const merged = mergeSearchPages(hosts);
        apart.push(ids(merged.issues));
        next = merged.next;
      }
      expect(apart, q).toEqual(together);
      expect(together.flat().length, q).toBeGreaterThan(0);

      for (const field of ["state", "assignee", "priority", "label"] as FacetField[]) {
        const whole = await facetsAcrossProjects(env, ws.workspaceId, actor, ast(q), { projectIds: both, field });
        const parts = await Promise.all(both.map((p) => facetsAcrossProjects(env, ws.workspaceId, actor, ast(q), { projectIds: [p], field })));
        const lists = parts.map((p) => {
          if ("error" in p) throw new Error(`${q}: ${p.error}`);
          return p.counts;
        });
        expect(whole, `${q} ${field}`).toEqual({ counts: mergeFacetCounts(lists) });
      }
    }
  });
});
