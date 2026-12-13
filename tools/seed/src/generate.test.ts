import { describe, expect, it } from "vitest";
import { generateWorkspace, PRESETS, type SeedOptions } from "./generate.ts";

const small: SeedOptions = {
  seed: 7,
  projects: 3,
  issuesPerProject: 20,
  commentsPerIssue: [0, 4],
  activityPerIssue: [1, 5],
  members: 6,
};

function groupBy<T extends { issue_id: string }>(rows: T[]): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const list = m.get(r.issue_id) ?? [];
    list.push(r);
    m.set(r.issue_id, list);
  }
  return m;
}

describe("seed", () => {
  it("same seed gives identical output", () => {
    expect(generateWorkspace(small)).toEqual(generateWorkspace(small));
  });

  it("a different seed gives different output", () => {
    const a = generateWorkspace(small);
    const b = generateWorkspace({ ...small, seed: 8 });
    expect(a.issues.map((i) => i.title)).not.toEqual(b.issues.map((i) => i.title));
    expect(a.issues[0]?.id).not.toEqual(b.issues[0]?.id);
  });

  it("counts match options", () => {
    const d = generateWorkspace(small);
    expect(d.members).toHaveLength(small.members);
    expect(d.members[0]?.role).toBe("owner");
    expect(d.projects).toHaveLength(small.projects);
    expect(d.workflowStates).toHaveLength(small.projects * 5);
    expect(d.issues).toHaveLength(small.projects * small.issuesPerProject);
    for (const p of d.projects) {
      expect(p.key).toMatch(/^[A-Z][A-Z0-9]{1,9}$/);
      expect(p.issue_counter).toBe(small.issuesPerProject);
    }
  });

  it("issue keys are sequential per project", () => {
    const d = generateWorkspace({ ...small, projects: 1, issuesPerProject: 5000, commentsPerIssue: [0, 0], activityPerIssue: [0, 0] });
    const key = d.projects[0]!.key;
    expect(key).toBe("WEB");
    expect(d.issues.map((i) => `${key}-${i.number}`)).toEqual(Array.from({ length: 5000 }, (_, n) => `WEB-${n + 1}`));
    const multi = generateWorkspace(small);
    for (const p of multi.projects) {
      const nums = multi.issues.filter((i) => i.project_id === p.id).map((i) => i.number);
      expect(nums).toEqual(Array.from({ length: small.issuesPerProject }, (_, n) => n + 1));
    }
  });

  it("per-issue counts and timestamps stay in range", () => {
    const d = generateWorkspace(small);
    const comments = groupBy(d.comments);
    const activity = groupBy(d.activity);
    for (const issue of d.issues) {
      const cs = comments.get(issue.id) ?? [];
      const as = activity.get(issue.id) ?? [];
      expect(cs.length).toBeGreaterThanOrEqual(0);
      expect(cs.length).toBeLessThanOrEqual(4);
      expect(as.length).toBeGreaterThanOrEqual(1);
      expect(as.length).toBeLessThanOrEqual(5);
      expect(issue.created_at).toBeLessThanOrEqual(issue.updated_at);
      expect(issue.priority).toBeGreaterThanOrEqual(0);
      expect(issue.priority).toBeLessThanOrEqual(4);
      for (const c of cs) {
        expect(c.created_at).toBeGreaterThanOrEqual(issue.created_at);
        expect(c.updated_at).toBeGreaterThanOrEqual(c.created_at);
        expect(issue.updated_at).toBeGreaterThanOrEqual(c.created_at);
      }
      for (const a of as) {
        expect(a.created_at).toBeGreaterThanOrEqual(issue.created_at);
        expect(issue.updated_at).toBeGreaterThanOrEqual(a.created_at);
      }
    }
  });

  it("the loadtest preset is large's members and first project", () => {
    // Decision 0002 measured large's first project (WEB); Task 1.9's staging check relies on the same data.
    expect(PRESETS.loadtest).toEqual({ ...PRESETS.large, projects: 1 });
    const d = generateWorkspace({ ...PRESETS.loadtest, commentsPerIssue: [0, 0], activityPerIssue: [0, 0] });
    expect(d.projects.map((p) => p.key)).toEqual(["WEB"]);
    expect(d.issues).toHaveLength(5000);
    expect(d.members).toHaveLength(40);
  });
});
