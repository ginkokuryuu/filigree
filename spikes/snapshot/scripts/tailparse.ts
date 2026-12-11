// Parses `wrangler tail --format json` output (pretty-printed JSON objects back to back) into
// one compact record per invocation. Request headers, cf geo data and the URL's key are dropped.
import { readFileSync } from "node:fs";

export type Invocation = {
  ts: number;
  model: string; // "stateless" (the Worker) | "durableObject"
  outcome: string;
  cpuTime: number;
  wallTime: number;
  role: string;
  label: string;
  rid: string;
  rows: number;
  bytes: number;
  written: number;
  event: string;
  exceptions: string[];
};

export function splitObjects(text: string): unknown[] {
  const out: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        out.push(JSON.parse(text.slice(start, i + 1)));
        start = -1;
      }
    }
  }
  return out;
}

type Raw = {
  eventTimestamp: number;
  executionModel: string;
  outcome: string;
  cpuTime: number;
  wallTime: number;
  logs: { message: unknown[] }[];
  exceptions: { name: string; message: string }[];
  scriptVersion?: { id: string };
  event: { request?: { url: string }; rpcMethod?: string; getWebSocketEvent?: { webSocketEventType: string } } | null;
};

export function parseTail(file: string): Invocation[] {
  return (splitObjects(readFileSync(file, "utf8")) as Raw[]).map((r) => {
    const inv: Invocation = {
      ts: r.eventTimestamp,
      model: r.executionModel,
      outcome: r.outcome,
      cpuTime: r.cpuTime,
      wallTime: r.wallTime,
      role: "",
      label: "",
      rid: "",
      rows: -1,
      bytes: -1,
      written: -1,
      event: r.event?.request
        ? `fetch ${new URL(r.event.request.url).pathname}`
        : r.event?.rpcMethod
          ? `rpc ${r.event.rpcMethod}`
          : r.event?.getWebSocketEvent
            ? `ws ${r.event.getWebSocketEvent.webSocketEventType}`
            : `other ${Object.keys(r.event ?? {}).join("+")}`,
      exceptions: r.exceptions.map((e) => `${e.name}: ${e.message}`),
    };
    for (const log of r.logs) {
      const m = log.message[0];
      if (typeof m !== "string" || !m.startsWith("SPIKE ")) continue;
      const o = JSON.parse(m.slice(6)) as Record<string, string | number>;
      if (typeof o.role === "string" && !o.role.endsWith("-done")) inv.role = o.role;
      if (!inv.label && typeof o.label === "string") inv.label = o.label;
      if (!inv.rid && typeof o.rid === "string") inv.rid = o.rid;
      if (typeof o.rows === "number") inv.rows = o.rows;
      if (typeof o.bytes === "number") inv.bytes = o.bytes;
      if (typeof o.written === "number") inv.written = o.written;
    }
    return inv;
  });
}

if (import.meta.main) {
  for (const inv of parseTail(process.argv[2] ?? "")) console.log(JSON.stringify(inv));
}
