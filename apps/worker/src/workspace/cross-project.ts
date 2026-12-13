// The only module that holds Durable Object stubs (decision 0004 §Decision 6, rule 3; enforced by
// ESLint `no-restricted-syntax` on `getByName`, `idFromName`, `idFromString` and `newUniqueId`, dotted,
// computed or destructured). Anything a user sees as one list
// across projects is merged here. It runs no SQL. In Phase 1 a workspace is one object, so every
// function is a pass-through to that object; Phase 4 routes projects to their own objects.
import { workspaceObjectName, type ObjectName } from "@filigree/sync";
import type { Env } from "../env";
import type { WorkspaceObject } from "./object";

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

/** Calls `fn` once per object that hosts part of the workspace. Phase 1: once, for the workspace object. */
export async function forEachHost<T>(
  env: Bindings,
  workspaceId: string,
  fn: (stub: DurableObjectStub<WorkspaceObject>, object: ObjectName) => Promise<T>,
): Promise<T[]> {
  return [await fn(workspaceStub(env, workspaceId), workspaceObjectName(workspaceId))];
}
