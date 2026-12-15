// A minimal MCP client for the worker tests (Task 3.10): one JSON-RPC request per HTTP POST to /mcp, as a stateless
// 2025-era client sends them (the handler's legacy lane), and its answer read from JSON or from an SSE stream.

/** The `/mcp` request for one JSON-RPC call. */
export function mcpRequest(origin: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}): Request {
  return new Request(`${origin}/mcp`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

export type JsonRpcAnswer = { result?: Record<string, unknown>; error?: { code: number; message: string } };

/** The JSON-RPC answer in a response: its JSON body, or the last `data:` event of its SSE stream. */
export async function readAnswer(res: Response): Promise<JsonRpcAnswer> {
  const text = await res.text();
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const events = text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim());
    return JSON.parse(events[events.length - 1] ?? "{}") as JsonRpcAnswer;
  }
  return JSON.parse(text) as JsonRpcAnswer;
}

export type ToolAnswer = { isError: boolean; text: string; json: unknown };

/** A `tools/call` result: whether it is a tool error, its text, and the text as JSON when it is JSON. */
export function toolAnswer(a: JsonRpcAnswer): ToolAnswer {
  if (a.error !== undefined) throw new Error(`JSON-RPC error ${a.error.code}: ${a.error.message}`);
  const r = a.result as { content?: { type: string; text?: string }[]; isError?: boolean };
  const text = (r.content ?? []).map((c) => c.text ?? "").join("");
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // a plain-text error
  }
  return { isError: r.isError === true, text, json };
}
