// Task 3.5: the shared inputs of the compiler parity test (apps/worker/test/query-parity.test.ts). The worker
// builds this fixture in one workspace object through its real write paths and runs every case through both
// compilers: `compileToPredicate` over the object's rows as the client's store holds them, and `compileToSql`
// in the object's SQLite with the real FTS5 index. They must return the same issues. Not a test file itself.

const H = 3_600_000;
const D = 24 * H;

/** The `now` every case resolves against (2026-01-20 12:00 UTC). */
export const PARITY_NOW = Date.UTC(2026, 0, 20, 12);

export type ParityMember = "me" | "ana" | "anb" | "bo";
/** Display names. `me` is the workspace owner; "Ana" is the first word of two members, so `ana` is ambiguous. */
export const PARITY_MEMBERS: Readonly<Record<ParityMember, string>> = { me: "Mia Park", ana: "Ana Lima", anb: "Ana Souza", bo: "Bo Chen" };

export type ParityLabel = "bug" | "ui" | "backend" | "old";
/** Label names; `old` is archived after its links are made (an archived label stays on its issues). */
export const PARITY_LABELS: Readonly<Record<ParityLabel, string>> = { bug: "Bug", ui: "UI", backend: "Backend", old: "Old" };
export const PARITY_ARCHIVED_LABEL: ParityLabel = "old";

export type ParityState = "Backlog" | "Todo" | "In Progress" | "Review" | "Feedback" | "Done" | "Canceled";

/** Written through apply while the FTS5 backfill is half done (the triggers skip rows it has not reached). */
export type ParityLater = { title?: string; description?: string; addLabels?: ParityLabel[]; deleted?: true; archived?: true };

type IssueCommon = {
  /** The fixture's own name for the issue; cases' expectations use it. */
  name: string;
  title: string;
  description: string;
  state: ParityState;
  assignee: ParityMember | null;
  creator: ParityMember;
  priority: 0 | 1 | 2 | 3 | 4;
  labels: ParityLabel[];
  later?: ParityLater;
};

/**
 * `WEB` issues are dev seed rows (`devSeedRows`), so they carry their own numbers, timestamps and deleted or
 * archived state. `API` issues are `issue.create` transactions submitted by their creator; the object assigns
 * their numbers (API-1, API-2, ... in this order) and timestamps. `createdLate` ones are created mid-backfill.
 */
export type ParityIssue =
  | (IssueCommon & { project: "WEB"; number: number; createdAt: number; updatedAt: number; deleted?: true; archived?: true })
  | (IssueCommon & { project: "API"; createdLate?: true });

const at = (y: number, m: number, d: number, h = 0) => Date.UTC(y, m - 1, d, h);

export const PARITY_ISSUES: readonly ParityIssue[] = [
  // API first: the lowest rowids, so the half-done backfill has indexed them.
  { name: "a1", project: "API", title: "Rate limits on login", description: "logins per minute", state: "Todo", assignee: "bo", creator: "bo", priority: 2, labels: ["backend"], later: { title: "Rate limits on login and signup" } },
  { name: "a2", project: "API", title: "Order service bug", description: "WEB-12 regression in the order flow", state: "Done", assignee: null, creator: "me", priority: 0, labels: ["bug", "old"] },
  { name: "a3", project: "API", title: "Caching headers", description: "Cache-Control foo-bar", state: "In Progress", assignee: "anb", creator: "ana", priority: 3, labels: [] },

  { name: "w1", project: "WEB", number: 1, title: "Login bug in order form", description: "The login button does nothing.", state: "Todo", assignee: "me", creator: "ana", priority: 1, createdAt: at(2025, 12, 1, 10), updatedAt: PARITY_NOW - H, labels: ["bug"] },
  // Created exactly at the start of 2026-01-01, last updated exactly now-7d.
  { name: "w2", project: "WEB", number: 2, title: "Café menu crashes", description: "Opening the café menu crashes the app.", state: "In Progress", assignee: "ana", creator: "me", priority: 2, createdAt: at(2026, 1, 1), updatedAt: PARITY_NOW - 7 * D, labels: ["bug", "ui"] },
  // 1 ms before 2026-01-01 and 1 ms after now-7d. SQLite keeps ø and ł (NFD would too); ó, ź, ü fold.
  { name: "w3", project: "WEB", number: 3, title: "Søren's Łódź report", description: "Bjørn says Zürich and Ærø fail.", state: "Todo", assignee: null, creator: "bo", priority: 0, createdAt: at(2026, 1, 1) - 1, updatedAt: PARITY_NOW - 7 * D + 1, labels: [], later: { addLabels: ["ui"] } },
  { name: "w4", project: "WEB", number: 4, title: "foo-bar menu", description: "", state: "Backlog", assignee: "bo", creator: "me", priority: 3, createdAt: at(2026, 1, 15), updatedAt: PARITY_NOW - 2 * D, labels: ["ui"] },
  // foo and bar, but never adjacent in that order.
  { name: "w5", project: "WEB", number: 5, title: "bar then foo", description: "foo and bar apart", state: "Done", assignee: null, creator: "ana", priority: 4, createdAt: at(2025, 11, 20), updatedAt: at(2025, 12, 20), labels: ["backend"] },
  // "layout" ends the title and "foo" starts the description: a phrase never spans columns.
  { name: "w6", project: "WEB", number: 6, title: "Fix layout", description: "foo panel is broken", state: "Review", assignee: "anb", creator: "bo", priority: 2, createdAt: at(2026, 1, 10), updatedAt: at(2026, 1, 10, 9), labels: [] },
  // SQLite keeps the Greek tonos (NFD strips it), folds final sigma to σ and long s to s.
  { name: "w7", project: "WEB", number: 10, title: "Ώρα greeting", description: "Final ς and long ſ", state: "Canceled", assignee: "me", creator: "me", priority: 0, createdAt: at(2026, 1, 5), updatedAt: PARITY_NOW - 3 * D, labels: [] },
  { name: "w8", project: "WEB", number: 11, title: "Cache invalidation", description: "The caching layer serves cached values.", state: "Todo", assignee: "ana", creator: "bo", priority: 3, createdAt: at(2026, 1, 12), updatedAt: PARITY_NOW - 12 * H, labels: ["backend"] },
  // WEB-12 by key; its own text says WEB-120, which is not the phrase "web 12".
  { name: "w9", project: "WEB", number: 12, title: "Ship the fix", description: "See WEB-120 for details.", state: "In Progress", assignee: "bo", creator: "ana", priority: 1, createdAt: at(2026, 1, 2), updatedAt: PARITY_NOW - 5 * D, labels: ["bug"] },
  { name: "w10", project: "WEB", number: 13, title: "Follow-up to WEB-12", description: "", state: "Todo", assignee: "me", creator: "me", priority: 2, createdAt: at(2026, 1, 3), updatedAt: PARITY_NOW - 4 * D, labels: [] },
  { name: "w11", project: "WEB", number: 14, title: "x:y mapping", description: "maps x to y", state: "Backlog", assignee: null, creator: "bo", priority: 0, createdAt: at(2026, 1, 4), updatedAt: at(2026, 1, 6), labels: [] },
  { name: "w12", project: "WEB", number: 15, title: "a-b testing", description: "A/B test of the order page", state: "Todo", assignee: "anb", creator: "ana", priority: 3, createdAt: at(2026, 1, 7), updatedAt: at(2026, 1, 8), labels: ["ui"], later: { archived: true } },
  { name: "w13", project: "WEB", number: 16, title: "Progress bar", description: "The in progress view shows a bar.", state: "In Progress", assignee: "bo", creator: "me", priority: 4, createdAt: at(2026, 1, 8), updatedAt: at(2026, 1, 9), labels: [], later: { deleted: true } },
  { name: "w14", project: "WEB", number: 17, title: "now-7d label", description: "Range 2026-01-01..2026-02-01 in text", state: "Todo", assignee: null, creator: "me", priority: 0, createdAt: at(2026, 1, 9), updatedAt: at(2026, 1, 11), labels: [] },
  { name: "w15", project: "WEB", number: 18, title: "Empty state for me", description: "me and empty are words here", state: "Done", assignee: "me", creator: "bo", priority: 0, createdAt: at(2026, 1, 11), updatedAt: at(2026, 1, 13), labels: ["ui"] },
  { name: "w16", project: "WEB", number: 19, title: "Deleted login issue", description: "login", state: "Todo", assignee: "me", creator: "me", priority: 1, createdAt: at(2026, 1, 13), updatedAt: PARITY_NOW - 2 * H, labels: ["bug"], deleted: true },
  { name: "w17", project: "WEB", number: 20, title: "Archived login issue", description: "login", state: "Todo", assignee: "me", creator: "me", priority: 1, createdAt: at(2026, 1, 14), updatedAt: PARITY_NOW - 3 * H, labels: ["bug"], archived: true },
  { name: "w18", project: "WEB", number: 100, title: "Hundredth issue", description: "", state: "Todo", assignee: "ana", creator: "ana", priority: 2, createdAt: at(2026, 1, 16), updatedAt: at(2026, 1, 17), labels: [] },
  { name: "w19", project: "WEB", number: 21, title: "Old label holder", description: "legacy", state: "Todo", assignee: null, creator: "ana", priority: 0, createdAt: at(2026, 1, 17), updatedAt: at(2026, 1, 18), labels: ["old"] },
  { name: "w20", project: "WEB", number: 22, title: "Naïve résumé", description: "NAÏVE coöperation", state: "Feedback", assignee: "ana", creator: "me", priority: 3, createdAt: at(2026, 1, 18), updatedAt: at(2026, 1, 19), labels: [], later: { description: "Rewritten résumé text" } },
  // 🥰 is newer than SQLite's tables (a token character); 😀 separates.
  { name: "w21", project: "WEB", number: 23, title: "emoji a🥰b and a😀b", description: "", state: "Todo", assignee: null, creator: "me", priority: 0, createdAt: at(2026, 1, 19), updatedAt: at(2026, 1, 19, 6), labels: [] },
  { name: "w22", project: "WEB", number: 24, title: "!!! ???", description: "...", state: "Todo", assignee: null, creator: "me", priority: 0, createdAt: at(2026, 1, 19, 12), updatedAt: at(2026, 1, 19, 18), labels: [] },
  // The random generator's vocabulary (test/random-query.ts PIECES), so that its queries, which AND several of
  // these words, match something other than nothing or everything.
  { name: "k1", project: "WEB", number: 30, title: "Web order bug report", description: "foo state for me: empty x:y and a-b in progress since now-7d, see 2026-01-01..2026-02-01 and now-14d..now; loginpage", state: "Review", assignee: "bo", creator: "anb", priority: 2, createdAt: at(2025, 12, 28), updatedAt: PARITY_NOW - 6 * D, labels: ["backend", "ui"] },
  { name: "k2", project: "WEB", number: 31, title: "Foo order", description: "web bug a-b", state: "Backlog", assignee: null, creator: "anb", priority: 4, createdAt: at(2026, 1, 6), updatedAt: at(2026, 1, 6), labels: [] },

  // Created mid-backfill, above the backfill's `upTo`: indexed by the insert trigger.
  { name: "a4", project: "API", createdLate: true, title: "Login timeout", description: "Session cache expires", state: "Todo", assignee: "me", creator: "me", priority: 1, labels: ["ui"] },
];

/**
 * One query. `expect` is the issues (fixture names, any order) both compilers must return without
 * `includeArchived`, `"all"` meaning every live issue; `expectArchived` the same with it. Cases without
 * them are checked for parity only. Every case runs both with and without `includeArchived`.
 */
export type ParityCase = { query: string; expect?: readonly string[] | "all"; expectArchived?: readonly string[] | "all" };

export const PARITY_CASES: readonly ParityCase[] = [
  // Structure and every field.
  { query: "", expect: "all", expectArchived: "all" },
  { query: "project: WEB" },
  { query: "project: API, web" },
  { query: "-project: WEB" },
  { query: "project: nosuch", expect: [] },
  { query: "-project: nosuch", expect: "all" },
  { query: "state: Todo" },
  { query: 'state: "In Progress", Done' },
  { query: "-state: Todo" },
  { query: "state: empty", expect: [] },
  { query: "assignee: me" },
  { query: "assignee: ana", expect: [] },
  { query: 'assignee: "Ana Lima", bo' },
  { query: "assignee: empty" },
  { query: "assignee: me, empty" },
  { query: "-assignee: bo" },
  { query: "-assignee: me, empty" },
  { query: "assignee: -empty" },
  { query: "reporter: me" },
  { query: '-reporter: "Ana Lima"' },
  { query: "label: bug" },
  { query: "label: bug, ui" },
  { query: "-label: bug" },
  { query: "label: empty" },
  { query: "label: -bug, empty" },
  { query: "label: old" },
  { query: "label: nosuch", expect: [] },
  { query: "-label: nosuch", expect: "all" },
  { query: "priority: urgent, high" },
  { query: "priority: empty" },
  { query: "-priority: low" },
  { query: "created: 2026-01-01", expect: ["w2"] },
  { query: "created: <2026-01-01" },
  { query: "created: >2026-01-01" },
  { query: "created: 2025-12-31, 2026-01-15" },
  { query: "created: 2026-01-01..2026-01-10" },
  { query: "created: 2026-01-05..2026-01-01", expect: [] },
  { query: "updated: >now-7d" },
  { query: "updated: <now-7d" },
  { query: "-updated: >now-7d" },
  { query: "updated: now-14d..now" },
  { query: "updated: now" },
  { query: "updated: >now-1m" },
  { query: "label: bug or assignee: empty" },
  { query: "(state: Todo or state: Done) -label: ui" },
  { query: "-(project: API or priority: urgent)" },
  { query: "state: Todo and priority: none" },

  // Free text.
  { query: "login", expect: ["w1", "a1", "a4"], expectArchived: ["w1", "a1", "a4", "w17"] },
  { query: "-login" },
  { query: "login bug" },
  { query: "logi*" },
  { query: "cach*" },
  { query: "cache" },
  { query: "signup", expect: ["a1"] },
  { query: "foo-bar", expect: ["w4", "a3"] },
  { query: '"foo bar"', expect: ["w4", "a3"] },
  { query: "foo bar", expect: ["w4", "w5", "a3"] },
  { query: "bar-foo", expect: [] },
  { query: "foo-ba*", expect: ["w4", "a3"] },
  { query: "layout-foo", expect: [] },
  { query: "!!!", expect: "all", expectArchived: "all" },
  { query: "-!!!", expect: [] },
  { query: "!!! login", expect: ["w1", "a1", "a4"] },
  { query: "søren", expect: ["w3"] },
  { query: "soren", expect: [] },
  { query: "Łódź", expect: ["w3"] },
  { query: "lodz", expect: [] },
  { query: "bjørn", expect: ["w3"] },
  { query: "bjorn", expect: [] },
  { query: "zurich", expect: ["w3"] },
  { query: "Café", expect: ["w2"] },
  { query: "cafe", expect: ["w2"] },
  { query: "ώρα", expect: ["w7"] },
  { query: "ωρα", expect: [] },
  { query: "ς", expect: ["w7"] },
  { query: "naive resume", expect: ["w20"] },
  { query: "rewritten", expect: ["w20"] },
  { query: "cooperation", expect: [] },
  { query: "a🥰b", expect: ["w21"] },
  { query: "a😀b" },
  { query: "WEB-12", expect: ["w9", "w10", "a2"] },
  { query: "web-12", expect: ["w9", "w10", "a2"] },
  { query: "web-1*" },
  { query: "WEB-012", expect: [] },
  { query: "API-1", expect: ["a1"] },
  { query: "api-*" },
  { query: "-WEB-12" },
  { query: "WEB-12 or API-2" },
  { query: "login or cach*" },
  { query: "-cache login" },
  { query: "x:y", expect: ["w11", "k1"] },
  { query: "^login", expect: ["w1", "a1", "a4"] },
  { query: "title:login", expect: [] },
  { query: "NEAR login*" },
  { query: '"in progress"', expect: ["k1"] },
  { query: '"now-7d"', expect: ["w14", "k1"] },
  { query: '"2026-01-01..2026-02-01"', expect: ["w14", "k1"] },
  { query: "me empty", expect: ["w15", "k1"] },
  { query: "project: WEB state: Todo login*", expect: ["w1"], expectArchived: ["w1", "w17"] },
  { query: "label: bug -login" },
  { query: "assignee: me cach*" },
  { query: "archived", expect: [], expectArchived: ["w17"] },
  { query: "deleted", expect: [], expectArchived: [] },
  { query: "progress", expect: ["k1"] },
];

/** The random parity run (decision 0007's oracle): `randomQueries(PARITY_RANDOM_SEED, PARITY_RANDOM_COUNT)`. */
export const PARITY_RANDOM_SEED = 35;
export const PARITY_RANDOM_COUNT = 300;
