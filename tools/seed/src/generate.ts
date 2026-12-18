import { CONNECTORS, VERBS, WORDS } from "./words.ts";

export type SeedOptions = {
  seed: number;
  projects: number;
  issuesPerProject: number;
  commentsPerIssue: [min: number, max: number];
  activityPerIssue: [min: number, max: number];
  members: number;
  /**
   * Workspace labels (Task 2.5's `perf` preset); each issue gets up to two of them. Drawn from a separate
   * generator after everything else, so a preset without labels (0, the default) keeps every id it had.
   */
  labels?: number;
};

export type MemberRole = "owner" | "admin" | "member" | "viewer";
export type StateCategory = "backlog" | "unstarted" | "started" | "completed" | "canceled";
/** Domain field names (`ActivityField` in @filigree/domain), as apply writes them; the seed generates these four. */
export type ActivityField = "stateId" | "assigneeId" | "priority" | "title";

export type MemberRow = { user_id: string; role: MemberRole; name: string; image: string | null; joined_at: number };
export type ProjectRow = {
  id: string;
  key: string;
  name: string;
  visibility: "workspace" | "private";
  issue_counter: number;
  created_at: number;
  archived_at: number | null;
};
export type WorkflowStateRow = { id: string; project_id: string; name: string; category: StateCategory; position: number };
export type IssueRow = {
  id: string;
  project_id: string;
  number: number;
  title: string;
  description: string;
  state_id: string;
  assignee_id: string | null;
  creator_id: string;
  created_at: number;
  updated_at: number;
  priority: number;
};
export type CommentRow = {
  id: string;
  issue_id: string;
  project_id: string;
  author_id: string;
  /** The agent's client name; null for a person (every seeded comment). */
  via: string | null;
  body: string;
  created_at: number;
  updated_at: number;
};
/**
 * The `activity` table's row, in the format apply writes (`Activity` in @filigree/domain): `actor` is
 * the `Actor` JSON `{ userId, via }`, `from_value` and `to_value` are JSON text (`null` for no assignee).
 */
export type ActivityRow = {
  id: string;
  issue_id: string;
  project_id: string;
  actor: string;
  field: ActivityField;
  from_value: string | null;
  to_value: string | null;
  created_at: number;
};

export type LabelRow = { id: string; name: string; color: string; archived_at: number | null };
export type IssueLabelRow = { issue_id: string; label_id: string; project_id: string };

export type SeedData = {
  members: MemberRow[];
  projects: ProjectRow[];
  workflowStates: WorkflowStateRow[];
  issues: IssueRow[];
  comments: CommentRow[];
  activity: ActivityRow[];
  labels: LabelRow[];
  issueLabels: IssueLabelRow[];
};

export const PRESETS: Record<"large" | "medium" | "small" | "loadtest" | "perf" | "gigabyte", SeedOptions> = {
  large: { seed: 1, projects: 8, issuesPerProject: 5000, commentsPerIssue: [0, 12], activityPerIssue: [2, 20], members: 40 },
  // Upgrade test in CI (Task 4.8): 2 projects x 250 issues = 500 issues.
  medium: { seed: 1, projects: 2, issuesPerProject: 250, commentsPerIssue: [0, 3], activityPerIssue: [1, 3], members: 10, labels: 6 },
  small: { seed: 1, projects: 2, issuesPerProject: 50, commentsPerIssue: [0, 3], activityPerIssue: [1, 3], members: 5 },
  // The persistent staging workspace of the CPU budget check (Task 1.9): 1 project x 5,000 issues + 40 members,
  // about 30,000 rows written, loaded once. With large's seed and ranges it is exactly large's members and its
  // first project (WEB), the data decision 0002 measured.
  loadtest: { seed: 1, projects: 1, issuesPerProject: 5000, commentsPerIssue: [0, 12], activityPerIssue: [2, 20], members: 40 },
  // The list and board e2e tests (Tasks 2.5 and 2.8): 10,000 issues in one project, a few labels, no comments
  // and no activity, about 61,000 rows written locally (the CI e2e job loads it instead of `large`).
  perf: { seed: 1, projects: 1, issuesPerProject: 10_000, commentsPerIssue: [0, 0], activityPerIssue: [0, 0], members: 40, labels: 6 },
  // Gate 4 local size check (Task 4.10): 8 projects x 25,000 issues (~200k issues with comments + activity).
  gigabyte: { seed: 1, projects: 8, issuesPerProject: 25_000, commentsPerIssue: [0, 6], activityPerIssue: [1, 8], members: 40, labels: 8 },
};

/** The perf preset's label names, in order; a palette key each (`LABEL_COLORS` in @filigree/domain). */
const LABELS: [string, string][] = [
  ["Bug", "red"],
  ["Feature", "blue"],
  ["Docs", "teal"],
  ["Design", "rose"],
  ["Performance", "amber"],
  ["Security", "brown"],
  ["Chore", "grey"],
  ["Question", "olive"],
];

const BASE_EPOCH = Date.UTC(2026, 0, 1);
const DAY = 86_400_000;
const PROJECT_KEYS = ["WEB", "API", "DOCS", "INFRA", "MOBILE", "DATA", "AUTH", "BILLING"];
const DEFAULT_STATES: [string, StateCategory][] = [
  ["Backlog", "backlog"],
  ["Todo", "unstarted"],
  ["In Progress", "started"],
  ["Done", "completed"],
  ["Canceled", "canceled"],
];
// Same order as before Task 2.1 renamed them, so the random sequence (and every id) is unchanged.
const ACTIVITY_FIELDS: readonly ActivityField[] = ["stateId", "assigneeId", "priority", "title"];

/** mulberry32: small, fast, deterministic 32-bit PRNG. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateWorkspace(opts: SeedOptions): SeedData {
  const rand = mulberry32(opts.seed);
  const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)] as T;
  const hex = (n: number) => {
    let s = "";
    for (let i = 0; i < n; i++) s += Math.floor(rand() * 16).toString(16);
    return s;
  };
  const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-${(8 + Math.floor(rand() * 4)).toString(16)}${hex(3)}-${hex(12)}`;
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
  const words = (n: number) => Array.from({ length: n }, () => pick(WORDS)).join(" ");
  const sentence = (min: number, max: number) => `${cap(words(int(min, max)))}.`;
  const title = () => `${cap(pick(VERBS))} ${words(int(1, 2))} ${pick(CONNECTORS)} ${words(int(1, 3))}`;
  const paragraph = (minS: number, maxS: number) =>
    Array.from({ length: int(minS, maxS) }, () => sentence(6, 14)).join(" ");
  /** The element after `x` in `xs` (wrapping): a change that does not consume a random number. */
  const after = <T>(xs: readonly T[], x: T): T => xs[(xs.indexOf(x) + 1) % xs.length] as T;

  const members: MemberRow[] = [];
  for (let i = 0; i < opts.members; i++) {
    const roll = rand();
    const role: MemberRole = i === 0 ? "owner" : roll < 0.1 ? "admin" : roll < 0.85 ? "member" : "viewer";
    const user_id = uuid();
    members.push({
      user_id,
      role,
      name: `${cap(pick(WORDS))} ${cap(pick(WORDS))}`,
      image: `https://avatars.example.com/${user_id}.png`,
      joined_at: BASE_EPOCH + int(0, 30 * DAY),
    });
  }
  const userIds = members.map((m) => m.user_id);

  const projects: ProjectRow[] = [];
  const workflowStates: WorkflowStateRow[] = [];
  const issues: IssueRow[] = [];
  const comments: CommentRow[] = [];
  const activity: ActivityRow[] = [];

  for (let p = 0; p < opts.projects; p++) {
    const projectId = uuid();
    projects.push({
      id: projectId,
      key: PROJECT_KEYS[p] ?? `PRJ${p + 1}`,
      name: `${cap(pick(WORDS))} ${cap(pick(WORDS))}`,
      visibility: "workspace",
      issue_counter: opts.issuesPerProject,
      created_at: BASE_EPOCH + int(30 * DAY, 60 * DAY),
      archived_at: null,
    });
    const stateIds: string[] = [];
    DEFAULT_STATES.forEach(([name, category], idx) => {
      const id = uuid();
      stateIds.push(id);
      workflowStates.push({ id, project_id: projectId, name, category, position: idx + 1 });
    });

    for (let n = 1; n <= opts.issuesPerProject; n++) {
      const issueId = uuid();
      const created = BASE_EPOCH + int(60 * DAY, 300 * DAY);
      const issue: IssueRow = {
        id: issueId,
        project_id: projectId,
        number: n,
        title: title(),
        description: paragraph(2, 5),
        state_id: pick(stateIds),
        assignee_id: rand() < 0.25 ? null : pick(userIds),
        creator_id: pick(userIds),
        created_at: created,
        updated_at: created,
        priority: int(0, 4),
      };
      let last = created;
      const firstComment = comments.length;

      const commentCount = int(opts.commentsPerIssue[0], opts.commentsPerIssue[1]);
      for (let c = 0; c < commentCount; c++) {
        const at = created + int(1, 60 * DAY);
        comments.push({
          id: uuid(),
          issue_id: issueId,
          project_id: projectId,
          author_id: pick(userIds),
          via: null,
          body: paragraph(1, 2),
          created_at: at,
          updated_at: rand() < 0.1 ? at + int(1, DAY) : at,
        });
        last = Math.max(last, at);
      }

      const activityCount = int(opts.activityPerIssue[0], opts.activityPerIssue[1]);
      for (let a = 0; a < activityCount; a++) {
        const at = created + int(1, 60 * DAY);
        const field = pick(ACTIVITY_FIELDS);
        // A line records a change, so `to` differs from `from` (moved on without another random draw).
        let from: string | number | null;
        let to: string | number;
        if (field === "stateId") {
          from = pick(stateIds);
          to = pick(stateIds);
          if (to === from) to = after(stateIds, to);
        } else if (field === "assigneeId") {
          from = rand() < 0.3 ? null : pick(userIds);
          to = pick(userIds);
          if (to === from) to = after(userIds, to);
        } else if (field === "priority") {
          from = int(0, 4);
          to = int(0, 4);
          if (to === from) to = (to + 1) % 5;
        } else {
          from = title();
          to = title();
        }
        activity.push({
          id: uuid(),
          issue_id: issueId,
          project_id: projectId,
          actor: JSON.stringify({ userId: pick(userIds), via: null }),
          field,
          from_value: JSON.stringify(from),
          to_value: JSON.stringify(to),
          created_at: at,
        });
        last = Math.max(last, at);
      }

      issue.updated_at = last;
      // Every comment no newer than its issue's `updated_at` (a clamp, so the random sequence and every
      // issue row stay as they were: the staging `loadtest` top-up relies on the same issue ids).
      for (const comment of comments.slice(firstComment)) comment.updated_at = Math.min(comment.updated_at, last);
      issues.push(issue);
    }
  }

  // Labels last, from their own generator: the rows above are the same with or without them.
  const labels: LabelRow[] = [];
  const issueLabels: IssueLabelRow[] = [];
  const labelCount = Math.min(opts.labels ?? 0, LABELS.length);
  if (labelCount > 0) {
    const lrand = mulberry32(opts.seed + 0x1abe1);
    const lhex = (n: number) => {
      let out = "";
      for (let i = 0; i < n; i++) out += Math.floor(lrand() * 16).toString(16);
      return out;
    };
    const luuid = () => `${lhex(8)}-${lhex(4)}-4${lhex(3)}-${(8 + Math.floor(lrand() * 4)).toString(16)}${lhex(3)}-${lhex(12)}`;
    for (const [name, color] of LABELS.slice(0, labelCount)) labels.push({ id: luuid(), name, color, archived_at: null });
    for (const issue of issues) {
      // About half the issues get one label, a few of those a second.
      if (lrand() < 0.5) continue;
      const first = Math.floor(lrand() * labelCount);
      issueLabels.push({ issue_id: issue.id, label_id: labels[first]!.id, project_id: issue.project_id });
      if (lrand() < 0.2) {
        const second = (first + 1 + Math.floor(lrand() * (labelCount - 1))) % labelCount;
        issueLabels.push({ issue_id: issue.id, label_id: labels[second]!.id, project_id: issue.project_id });
      }
    }
  }

  return { members, projects, workflowStates, issues, comments, activity, labels, issueLabels };
}
