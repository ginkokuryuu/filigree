// Browser error reporting (Task 2.9): uncaught errors (`error`) and unhandled rejections
// (`unhandledrejection`), errors a boundary catches (the router's `defaultOnCatch` and React's `onCaughtError`,
// through `reportCaughtError`: a render error never reaches `window`), errors thrown in MobX reactions
// (`onReactionError`), and local store write failures (store/persist.ts, through `reportClientError`), go
// to `POST /api/client-errors` as `{ message, stack?, route, release }`; the Worker keeps an Analytics Engine
// point per report (apps/worker/src/routes/client-errors.ts).
//
// What leaves the browser, and what never does:
// - `message`: the exception's own string (`<name>: <message>`), cut to `MESSAGE_MAX_CHARS`, the length the
//   Worker stores. Nothing else is added to it: no issue title, description, comment or field value beyond
//   what an exception string already holds. Store write failures send only the error's name.
// - `stack`: only the frames (code locations in the app's bundle), never the stack's first line, which
//   repeats the whole message.
// - `route`: the route pattern (`/invite/$token`, `/w/$slug/issues/$key`), never the URL: no ids, slugs,
//   search or invite tokens.
// - `release`: the build id (Vite injects it, vite.config.ts).
//
// Noise is dropped before it is counted: ResizeObserver loop warnings, opaque cross-origin "Script error."
// events, and errors from scripts of another origin (browser extensions). Only `main.tsx` installs the
// reporter, so unit tests, which make errors on purpose, never send anything; a report that cannot be sent
// is dropped, never reported in turn. At most `REPORTS_PER_MINUTE` go out a minute, and the same message at
// most once a minute (the Worker allows 10 per session per minute too).

import { onReactionError } from "mobx";

export interface ClientErrorReport {
  message: string;
  stack?: string;
  route: string;
  release: string;
}

export const REPORT_URL = "/api/client-errors";
/** Characters of the message sent (the Worker stores as many). */
export const MESSAGE_MAX_CHARS = 200;
/** Characters of the stack's frames sent. */
export const STACK_MAX_CHARS = 4000;
/** The Worker's cap on a report's body (413 above). */
export const REPORT_BODY_MAX_BYTES = 8 * 1024;
export const REPORTS_PER_MINUTE = 10;
const MINUTE_MS = 60_000;

export interface ReporterOptions {
  /** The current route's pattern (`routePattern`). */
  route: () => string;
  release: string;
  /** Where `error` and `unhandledrejection` are listened for: `window`. */
  target?: EventTarget;
  /** This page's origin: an error from a script elsewhere is not ours. */
  origin?: string;
  /** Sends one report's JSON body; the default POSTs it to `REPORT_URL`. */
  send?: (body: string) => Promise<unknown>;
  now?: () => number;
}

/** The leaf route's pattern, from the router's matches (`router.state.matches`); "unknown" with none. */
export function routePattern(matches: readonly { routeId: string }[]): string {
  return matches.at(-1)?.routeId ?? "unknown";
}

const encoder = new TextEncoder();

/**
 * A frame line in its full shape, so no line of a multi-line message passes: V8's `    at fn (url:line:col)` or
 * `    at url:line:col`, Firefox's and Safari's `fn@url:line:col`, each with a script URL (`scheme://…`) and
 * nothing after the location.
 */
const FRAME = [/^\s+at (?:.* \()?[a-z][\w+.-]*:\/\/\S+:\d+:\d+\)?$/, /^[^\s@]*@[a-z][\w+.-]*:\/\/\S+:\d+:\d+$/];

/** A stack's frame lines, without the message lines. */
function stackFrames(stack: string | undefined): string | undefined {
  if (stack === undefined) return undefined;
  const frames = stack.split("\n").filter((line) => FRAME.some((re) => re.test(line)));
  return frames.length === 0 ? undefined : frames.join("\n").slice(0, STACK_MAX_CHARS);
}

/** An exception as `<name>: <message>`, and its stack; a rejection with something else gets a fixed prefix. */
function describe(e: unknown, rejected: boolean): { message: string; stack: string | undefined } {
  if (e instanceof Error) return { message: `${e.name}: ${e.message}`, stack: e.stack };
  const text = typeof e === "string" ? e : String(e);
  return { message: rejected ? `Unhandled rejection: ${text}` : text, stack: undefined };
}

const NOISE = [/ResizeObserver loop/i];

class ErrorReporter {
  /** When each report in the last minute went out. */
  private sentAt: number[] = [];
  /** Each message sent in the last minute, with when. */
  private readonly recent = new Map<string, number>();

  constructor(private readonly opts: Required<Pick<ReporterOptions, "route" | "release" | "send" | "now">>) {}

  report(message: string, stack?: string): void {
    if (NOISE.some((re) => re.test(message))) return;
    const now = this.opts.now();
    this.sentAt = this.sentAt.filter((t) => t > now - MINUTE_MS);
    for (const [m, t] of this.recent) if (t <= now - MINUTE_MS) this.recent.delete(m);
    const cut = (message || "error").slice(0, MESSAGE_MAX_CHARS);
    if (this.recent.has(cut) || this.sentAt.length >= REPORTS_PER_MINUTE) return;
    this.sentAt.push(now);
    this.recent.set(cut, now);
    let route = "unknown";
    try {
      route = this.opts.route();
    } catch {
      // No router yet: "unknown".
    }
    // Within the Worker's caps (256 and 64 characters), or it would refuse every report.
    const report: ClientErrorReport = { message: cut, route: route.slice(0, 256), release: this.opts.release.slice(0, 64) };
    const frames = stackFrames(stack);
    if (frames !== undefined) report.stack = frames;
    let body = JSON.stringify(report);
    if (encoder.encode(body).byteLength > REPORT_BODY_MAX_BYTES) {
      delete report.stack;
      body = JSON.stringify(report);
    }
    try {
      this.opts.send(body).catch(() => {});
    } catch {
      // Dropped: a report never reports itself.
    }
  }
}

/** The installed reporter; null until `installErrorReporting` (and in unit tests). */
let active: ErrorReporter | null = null;

/** Reports `message` (and `stack`) when reporting is installed; otherwise does nothing. Never throws. */
export function reportClientError(message: string, stack?: string): void {
  active?.report(message, stack);
}

const defaultSend = (body: string): Promise<unknown> =>
  fetch(REPORT_URL, { method: "POST", headers: { "content-type": "application/json" }, body, credentials: "same-origin", keepalive: true });

/** Errors `reportCaughtError` has sent: a render error reaches both the router's boundary and React's handler. */
const caught = new WeakSet<object>();

/**
 * Reports an error a boundary or MobX caught (so it never reached `window`), once per error object, when
 * reporting is installed. Never throws.
 */
export function reportCaughtError(e: unknown): void {
  if (typeof e === "object" && e !== null) {
    if (caught.has(e)) return;
    caught.add(e);
  }
  const { message, stack } = describe(e, false);
  reportClientError(message, stack);
}

/** Starts reporting: listens on `target` (window) and serves `reportClientError`. Returns the uninstall. */
export function installErrorReporting(opts: ReporterOptions): () => void {
  const target = opts.target ?? window;
  const origin = opts.origin ?? window.location.origin;
  const reporter = new ErrorReporter({
    route: opts.route,
    release: opts.release,
    send: opts.send ?? defaultSend,
    now: opts.now ?? Date.now,
  });
  const onError = (event: Event) => {
    const e = event as ErrorEvent;
    const filename = e.filename ?? "";
    // Opaque: a script of another origin, with no detail. Or one we can see is not ours (an extension's).
    if (e.error == null && /^Script error\.?$/.test(e.message ?? "")) return;
    if (filename !== "" && !filename.startsWith(`${origin}/`)) return;
    const { message, stack } = e.error == null ? { message: e.message ?? "error", stack: undefined } : describe(e.error, false);
    reporter.report(message, stack);
  };
  const onRejection = (event: Event) => {
    const { message, stack } = describe((event as PromiseRejectionEvent).reason, true);
    reporter.report(message, stack);
  };
  target.addEventListener("error", onError);
  target.addEventListener("unhandledrejection", onRejection);
  active = reporter;
  // MobX catches what a reaction throws and only logs it.
  const offReactions = onReactionError((e) => reportCaughtError(e));
  return () => {
    target.removeEventListener("error", onError);
    target.removeEventListener("unhandledrejection", onRejection);
    offReactions();
    if (active === reporter) active = null;
  };
}
