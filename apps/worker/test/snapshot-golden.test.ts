// Task 2.11: snapshot pages are byte-identical across the allocation work. One object built from fixed rows only
// (the seed's `small` preset at 300 issues a project, plus labels, and hand-made rows with escapes, non-ASCII text
// and bodies that trip the byte cap), walked page by page through `snapshotResponse` for several readers, filters
// and object roles. The SHA-256 of every page body, in order, is pinned: it was recorded from the page build before
// Task 2.11.
import { env, runInDurableObject } from "cloudflare:test";
import { CHANGES_MAX_BYTES } from "@filigree/sync";
import { generateWorkspace, PRESETS } from "@filigree/seed";
import { describe, expect, it } from "vitest";
import { snapshotResponse } from "../src/workspace/snapshot";

const seed = generateWorkspace({ ...PRESETS.small, issuesPerProject: 300, labels: 5 });
const [web, api] = seed.projects;
const owner = seed.members.find((m) => m.role === "owner")!.user_id;
const plain = seed.members.find((m) => m.role === "member")!.user_id;
const viewer = seed.members.find((m) => m.role === "viewer")?.user_id ?? seed.members[seed.members.length - 1]!.user_id;

/** Text that JSON escapes or that UTF-8 spends 2 to 4 bytes on. */
const TRICKY = [
  'quote " backslash \\ slash / tab \t newline \n return \r',
  "control \u0000 \u0001 \u001f del \u007f",
  "line sep \u2028 para sep \u2029",
  "é ñ ü ß — “quoted” ‘single’",
  "日本語のテキスト 한국어 中文",
  "emoji 😀 🎉 👩\u200d💻 flag 🇫🇷",
  "lone surrogates \ud800 x \udfff",
  "",
];

/** `n` characters of mixed-width text: the byte cap then falls inside multi-byte runs. */
const mixed = (n: number, salt: number) => {
  const unit = `${salt} é日😀 abc " \\ \n `;
  return unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
};

function load(sql: SqlStorage): void {
  sql.exec("INSERT INTO meta (key, value) VALUES ('workspace_id', 'ws-golden'), ('role', 'workspace')");
  for (const m of seed.members) {
    sql.exec("INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, ?, ?)", m.user_id, m.role, m.name, m.image, m.joined_at);
  }
  seed.projects.forEach((p, i) => {
    // The second project is private, with `plain` as its only listed member.
    sql.exec(
      "INSERT INTO projects (id, key, name, visibility, created_at, archived_at, color) VALUES (?, ?, ?, ?, ?, ?, ?)",
      p.id,
      p.key,
      i === 0 ? TRICKY[0] : p.name,
      i === 0 ? "workspace" : "private",
      p.created_at,
      i === 0 ? null : p.created_at + 1,
      i === 0 ? "blue" : null,
    );
  });
  sql.exec("INSERT INTO project_members (project_id, user_id) VALUES (?, ?)", api!.id, plain);
  seed.workflowStates.forEach((s, i) => {
    sql.exec(
      "INSERT INTO workflow_states (id, project_id, name, category, position) VALUES (?, ?, ?, ?, ?)",
      s.id,
      s.project_id,
      s.name,
      s.category,
      s.position + (i % 2 === 0 ? 0.5 : 0),
    );
  });
  const issue = (i: typeof seed.issues[number], n: number, over: { title?: string; description?: string } = {}) =>
    sql.exec(
      `INSERT INTO issues (id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at,
         priority, sort_order, deleted_at, deleted_by, archived_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      i.id,
      i.project_id,
      i.number,
      over.title ?? i.title,
      over.description ?? i.description,
      i.state_id,
      i.assignee_id,
      i.creator_id,
      i.created_at,
      i.updated_at,
      i.priority,
      n % 3 === 0 ? null : n * 1.25 - 7,
      n % 11 === 0 ? i.updated_at + 5 : null,
      n % 11 === 0 ? owner : null,
      n % 13 === 0 ? i.updated_at + 9 : null,
    );
  seed.issues.forEach((i, n) => issue(i, n, n < TRICKY.length ? { title: TRICKY[n]!, description: TRICKY[(n + 3) % TRICKY.length]! } : {}));
  // Large bodies in the first project: pages stop on bytes, and one row alone is over the cap.
  const base = seed.issues.filter((i) => i.project_id === web!.id);
  const big = [70_000, 90_000, 45_000, 60_000, CHANGES_MAX_BYTES + 5_000, 30_000];
  big.forEach((size, k) => {
    const from = base[k]!;
    issue({ ...from, id: `big-${k}`, number: 10_000 + k }, k, { description: mixed(size, k) });
  });
  for (const c of seed.comments) {
    sql.exec(
      "INSERT INTO comments (id, issue_id, project_id, author_id, via, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      c.id,
      c.issue_id,
      c.project_id,
      c.author_id,
      c.via,
      c.body,
      c.created_at,
      c.updated_at,
    );
  }
  for (const a of seed.activity) {
    sql.exec(
      "INSERT INTO activity (id, issue_id, project_id, actor, field, from_value, to_value, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      a.id,
      a.issue_id,
      a.project_id,
      a.actor,
      a.field,
      a.from_value,
      a.to_value,
      a.created_at,
    );
  }
  seed.labels.forEach((l, i) => {
    sql.exec("INSERT INTO labels (id, name, color, archived_at) VALUES (?, ?, ?, ?)", l.id, i === 0 ? TRICKY[4] : l.name, l.color, i === 1 ? 123 : null);
  });
  for (const link of seed.issueLabels) {
    sql.exec("INSERT INTO issue_labels (issue_id, label_id, project_id) VALUES (?, ?, ?)", link.issue_id, link.label_id, link.project_id);
  }
  seed.issues.slice(0, 12).forEach((i, k) => {
    sql.exec(
      `INSERT INTO attachments (id, issue_id, project_id, name, content_type, size, uploader_id, created_at, removed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `att-${k}`,
      i.id,
      i.project_id,
      TRICKY[k % TRICKY.length] || `file-${k}.png`,
      "image/png",
      1_000 + k,
      i.creator_id,
      i.created_at + k,
      k % 4 === 0 ? i.created_at + 100 : null,
    );
  });
  [
    ["ss-1", owner, "mine", "assignee: me", 0],
    ["ss-2", plain, "theirs, private", "priority: high", 0],
    ["ss-3", plain, TRICKY[5], `label: "${TRICKY[3]}"`, 1],
    ["ss-4", viewer, "viewer's shared", "-state: Done", 1],
  ].forEach(([id, ownerId, name, query, shared], k) => {
    sql.exec("INSERT INTO saved_searches (id, owner_id, name, query, shared, created_at) VALUES (?, ?, ?, ?, ?, ?)", id, ownerId, name, query, shared, 1_700_000_000_000 + k);
  });
}

const pageUrl = (cursor: string | null, projects: string | null) => {
  const url = new URL("https://filigree.test/api/w/ws-golden/snapshot");
  if (cursor !== null) url.searchParams.set("cursor", cursor);
  if (projects !== null) url.searchParams.set("projects", projects);
  return url;
};

/**
 * Every page body for `userId` (and `projects`), in order, as bytes; follows `nextCursor`. Then every page again,
 * each `Response` built before any is read: the page writer reuses one buffer (json-bytes.ts), so this holds only
 * while `new Response` copies its body at once.
 */
/** Fixed wall-clock time so partial sync's 180-day active cutoff (Task 4.1) is deterministic across runs. */
const GOLDEN_NOW = Date.UTC(2026, 11, 1);

async function walk(sql: SqlStorage, userId: string, projects: string | null): Promise<Uint8Array[]> {
  const pages: Uint8Array[] = [];
  const cursors: (string | null)[] = [];
  let cursor: string | null = null;
  do {
    const res = snapshotResponse(sql, userId, pageUrl(cursor, projects), GOLDEN_NOW);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = new Uint8Array(await res.arrayBuffer());
    pages.push(body);
    cursors.push(cursor);
    cursor = (JSON.parse(new TextDecoder().decode(body)) as { nextCursor: string | null }).nextCursor;
    expect(pages.length).toBeLessThan(100);
  } while (cursor !== null);
  const unread = cursors.map((c) => snapshotResponse(sql, userId, pageUrl(c, projects), GOLDEN_NOW));
  const again = await Promise.all(unread.map(async (res) => new Uint8Array(await res.arrayBuffer())));
  expect(again.map((p, i) => sameBytes(p, pages[i]!))).toEqual(pages.map(() => true));
  return pages;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function sha256(pages: readonly Uint8Array[]): Promise<string> {
  const all = new Uint8Array(pages.reduce((n, p) => n + p.byteLength + 1, 0));
  let at = 0;
  for (const p of pages) {
    all.set(p, at);
    at += p.byteLength;
    all[at++] = 10;
  }
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", all));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// [case, pages, bytes, SHA-256 of the pages joined by "\n"], recorded for MAX_COMMENT_ISSUE_QUERIES = 25 (at GOLDEN_NOW).
const GOLDEN: Record<string, [pages: number, bytes: number, sha256: string]> = {
  owner: [30, 1426651, "c38dc59205948ad9655047d80cd6ea9d2d979156028e4d3f3f5699ec0554c2c2"],
  "member with a private project": [30, 1426664, "2ae458dea1bbfff25ae44113ff94519e8ad20da6b3f6e778ac110416669cd74c"],
  viewer: [18, 1069894, "4b909df2250f3e7c8da366eb08fd297a23b8d98a95fcf3bcb8b9f126128a2f54"],
  "owner, projects filter": [15, 357299, "3f7330def0dfae8d19ac888e0e73dc421dd6c09fe3e8c9fa4e39682dc1553311"],
  "member, projects filter": [18, 1067950, "dfa491a4bc2bbd3b672522d47e781777de3892469800c053bc3bd3c4508ba4b4"],
  "owner, project object": [30, 1423994, "272a1ec98bd7e9bba2150e5a086c2a4a7f01e3a7a3f325317e1c7f383287a124"],
};

describe("snapshot golden (Task 2.11)", () => {
  it("every page body is byte-identical to the recorded walk", async () => {
    const stub = env.WORKSPACE.getByName(`golden-${crypto.randomUUID()}`);
    const got = await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      load(sql);
      const out: Record<string, [number, number, string]> = {};
      const record = async (name: string, userId: string, projects: string | null) => {
        const pages = await walk(sql, userId, projects);
        out[name] = [pages.length, pages.reduce((n, p) => n + p.byteLength, 0), await sha256(pages)];
      };
      await record("owner", owner, null);
      await record("member with a private project", plain, null);
      await record("viewer", viewer, null);
      await record("owner, projects filter", owner, `${api!.id},unknown-project`);
      await record("member, projects filter", plain, web!.id);
      sql.exec("UPDATE meta SET value = 'project' WHERE key = 'role'");
      await record("owner, project object", owner, null);
      return out;
    });
    expect(got).toEqual(GOLDEN);
  });
});
