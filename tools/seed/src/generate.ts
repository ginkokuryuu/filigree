import { CONNECTORS, VERBS, WORDS } from "./words.ts";

export type SeedOptions = {
  seed: number;
  projects: number;
  issuesPerProject: number;
  commentsPerIssue: [min: number, max: number];
  activityPerIssue: [min: number, max: number];
  members: number;
};

export type MemberRole = "owner" | "admin" | "member" | "viewer";
export type StateCategory = "backlog" | "unstarted" | "started" | "completed" | "canceled";
export type ActivityField = "state_id" | "assignee_id" | "priority" | "title";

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
  body: string;
  created_at: number;
  updated_at: number;
};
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

export type SeedData = {
  members: MemberRow[];
  projects: ProjectRow[];
  workflowStates: WorkflowStateRow[];
  issues: IssueRow[];
  comments: CommentRow[];
  activity: ActivityRow[];
};

export const PRESETS: Record<"large" | "small" | "loadtest", SeedOptions> = {
  large: { seed: 1, projects: 8, issuesPerProject: 5000, commentsPerIssue: [0, 12], activityPerIssue: [2, 20], members: 40 },
  small: { seed: 1, projects: 2, issuesPerProject: 50, commentsPerIssue: [0, 3], activityPerIssue: [1, 3], members: 5 },
  // The persistent staging workspace of the CPU budget check (Task 1.9): 1 project x 5,000 issues + 40 members,
  // about 30,000 rows written, loaded once. With large's seed and ranges it is exactly large's members and its
  // first project (WEB), the data decision 0002 measured.
  loadtest: { seed: 1, projects: 1, issuesPerProject: 5000, commentsPerIssue: [0, 12], activityPerIssue: [2, 20], members: 40 },
};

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
const ACTIVITY_FIELDS: readonly ActivityField[] = ["state_id", "assignee_id", "priority", "title"];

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

      const commentCount = int(opts.commentsPerIssue[0], opts.commentsPerIssue[1]);
      for (let c = 0; c < commentCount; c++) {
        const at = created + int(1, 60 * DAY);
        comments.push({
          id: uuid(),
          issue_id: issueId,
          project_id: projectId,
          author_id: pick(userIds),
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
        let from: string | null;
        let to: string | null;
        if (field === "state_id") {
          from = pick(stateIds);
          to = pick(stateIds);
        } else if (field === "assignee_id") {
          from = rand() < 0.3 ? null : pick(userIds);
          to = pick(userIds);
        } else if (field === "priority") {
          from = String(int(0, 4));
          to = String(int(0, 4));
        } else {
          from = title();
          to = title();
        }
        activity.push({
          id: uuid(),
          issue_id: issueId,
          project_id: projectId,
          actor: pick(userIds),
          field,
          from_value: from,
          to_value: to,
          created_at: at,
        });
        last = Math.max(last, at);
      }

      issue.updated_at = last;
      issues.push(issue);
    }
  }

  return { members, projects, workflowStates, issues, comments, activity };
}
