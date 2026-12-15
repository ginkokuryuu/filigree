// What a connected agent's scopes let it do now (Task 3.11). A grant's scopes can exceed the user's role: a viewer
// can approve `write` and `delete`, but the server re-checks the role on every MCP call and refuses them
// (Task 3.10). The settings page shows the scope and, beside it, what the role in that workspace allows.
import { can, type Role } from "@filigree/domain";
import { ROLE_NAME } from "@/lib/roles";

export interface AgentScope {
  scope: string;
  label: string;
  allowed: boolean;
  /** Why it is not allowed, or null. */
  note: string | null;
}

const LABEL: Record<string, string> = { read: "Read", write: "Write", delete: "Delete" };

/** `role` is the user's role in the grant's workspace, or undefined when that workspace's members are not loaded here. */
export function effectiveScopes(scopes: readonly string[], role: Role | undefined): AgentScope[] {
  return scopes.map((scope) => {
    if (!(scope in LABEL)) return { scope, label: scope, allowed: false, note: "not a Filigree scope" };
    const label = LABEL[scope]!;
    const allowed =
      role === undefined || scope === "read" || can(role, scope === "write" ? "issue.write" : "issue.delete");
    return { scope, label, allowed, note: allowed ? null : `not allowed for ${ROLE_NAME[role!].toLowerCase()}s` };
  });
}
