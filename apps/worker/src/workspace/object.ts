import { DEFAULT_WORKFLOW_STATES, isValidProjectKey, type Member, type Project, type WorkflowState } from "@filigree/domain";
import { transaction, type Actor, type Transaction } from "@filigree/sync";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { CountingSql, insertEntity, logInsert, type ApplyResult, type MirrorRow } from "./apply";
import { Hub } from "./hub";
import { migrate } from "./migrate";
import { WORKSPACE_MIGRATIONS } from "./schema";

export type InitOptions = {
  workspaceId: string;
  owner: { userId: string; name: string; image: string | null };
  firstProject: { key: string; name: string };
};

export class WorkspaceObject extends DurableObject<Env> {
  private readonly hub: Hub;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage, WORKSPACE_MIGRATIONS);
    });
    this.hub = new Hub(ctx);
  }

  /** The sync WebSocket upgrade, forwarded by `GET /api/w/:workspaceId/sync` with the actor header set. */
  override async fetch(request: Request): Promise<Response> {
    return this.hub.accept(request);
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.hub.message(ws, message);
  }

  override webSocketClose(ws: WebSocket): void {
    this.hub.closed(ws);
  }

  /** Closes sockets whose session expired. */
  override async alarm(): Promise<void> {
    await this.hub.alarm();
  }

  /**
   * Applies one transaction (RPC; also MCP in Phase 3) and fans it out to open sockets, through the
   * same serialized path as a socket `tx`. The transaction is validated here, at the object's boundary.
   */
  async submit(actor: Actor, tx: Transaction): Promise<ApplyResult> {
    const parsed = transaction.safeParse(tx);
    if (!parsed.success) return { ok: false, code: "invalid", message: parsed.error.issues[0]?.message ?? "invalid" };
    return this.hub.commit(actor, parsed.data);
  }

  /**
   * The hook `applyTransaction` takes (decision 0004 rule 6): mirrored workspace rows changed.
   * A `members` or `project_members` row refreshes that user's sockets; a `projects` row refreshes all.
   */
  onMirrorChanged(rows: MirrorRow[]): void {
    this.hub.onMirrorChanged(rows);
  }

  /**
   * Creates the workspace: meta, the owner, the first project with its counter and default states.
   * Idempotent. The member, project and state inserts are logged in `sync_log` (decision 0004 rule 9).
   */
  async init(opts: InitOptions): Promise<void> {
    const storage = this.ctx.storage;
    storage.transactionSync(() => {
      const db = new CountingSql(storage.sql);
      const existing = db.first<{ value: string }>("SELECT value FROM meta WHERE key = 'workspace_id'");
      if (existing) {
        if (existing.value !== opts.workspaceId) throw new Error(`object already holds workspace ${existing.value}`);
        return;
      }
      if (!isValidProjectKey(opts.firstProject.key)) throw new Error(`invalid project key ${opts.firstProject.key}`);

      db.all(
        "INSERT INTO meta (key, value) VALUES ('workspace_id', ?), ('role', 'workspace')",
        opts.workspaceId,
      );
      db.all("INSERT OR IGNORE INTO meta (key, value) VALUES ('pruned_floor', '0')");

      const now = Date.now();
      const txId = `init:${opts.workspaceId}`;
      const actor: Actor = { userId: opts.owner.userId, via: null };
      const { userId, name, image } = opts.owner;
      const member: Member = { userId, role: "owner", name, image, joinedAt: now };
      const project: Project = {
        id: crypto.randomUUID(),
        key: opts.firstProject.key,
        name: opts.firstProject.name,
        visibility: "workspace",
        createdAt: now,
        archivedAt: null,
      };
      insertEntity(db, "member", member);
      logInsert(db, txId, actor, "member", member, now);
      insertEntity(db, "project", project);
      logInsert(db, txId, actor, "project", project, now);
      // The counter is internal and not synced (rule 9 exemption).
      db.all("INSERT INTO counters (project_id, issue_counter) VALUES (?, 0)", project.id);
      DEFAULT_WORKFLOW_STATES.forEach((s, position) => {
        const state: WorkflowState = { id: crypto.randomUUID(), projectId: project.id, ...s, position };
        insertEntity(db, "workflow_state", state);
        logInsert(db, txId, actor, "workflow_state", state, now);
      });
    });
  }
}
