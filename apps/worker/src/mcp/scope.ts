// MCP scopes (Task 3.10). A token carries the scopes its grant approved (`AgentProps.scopes`, a snapshot taken when
// the user approved it); the library advertises scopes but does not enforce them, so every tool calls `requireScope`
// first. A tool's scope derives from the ops it may send (`OP_TAGS`, next to `OP_SCOPE` in @filigree/sync): none is
// a read tool, any `destructive` op needs `delete`, else `write`. Scopes only narrow what the user may do: every
// write still goes through `submit` → apply, which checks the user's role and membership at call time.
import { OP_TAGS, type Op } from "@filigree/sync";
import type { AgentProps, Scope } from "../oauth/grants";

/** A tool call refused before it ran. Thrown inside a tool, it becomes the tool's error result (`isError`). */
export class ToolError extends Error {}

/** The scope a tool that may send `ops` needs. */
export function toolScope(ops: readonly Op["kind"][]): Scope {
  if (ops.length === 0) return "read";
  return ops.some((kind) => OP_TAGS[kind] === "destructive") ? "delete" : "write";
}

/** Throws a `ToolError` unless the token was granted `scope`. Called first in every tool. */
export function requireScope(props: AgentProps, scope: Scope): void {
  if (!props.scopes.includes(scope)) {
    throw new ToolError(`forbidden: this agent's token lacks the "${scope}" scope (it has: ${props.scopes.join(", ") || "none"}); reconnect the agent and approve "${scope}"`);
  }
}
