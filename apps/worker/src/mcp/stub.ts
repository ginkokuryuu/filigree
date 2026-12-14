// The minimal `/mcp` (Task 3.9), so the OAuth tests have a protected target: the provider has already checked
// the bearer token (its audience is this origin's `/mcp`) and decrypted its props, and this answers 200 with the
// caller's AgentProps as JSON. Task 3.10 replaces it with the real MCP server.
import type { Env } from "../env";
import type { AgentProps } from "../oauth/grants";

export type McpHandler = { fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> };

export function createStubMcpHandler(): McpHandler {
  return {
    fetch: (_request, _env, ctx) => {
      const props = (ctx as ExecutionContext & { props: AgentProps }).props;
      return Response.json(props, { headers: { "cache-control": "no-store" } });
    },
  };
}
