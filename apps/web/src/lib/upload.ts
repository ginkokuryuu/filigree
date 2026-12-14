// Uploads through the Worker (Task 2.3, decision 0006): every file goes to our own routes, which store it
// in R2 through the binding after their own checks. The `File` itself is the `fetch` body, so the browser
// streams it from disk and sends its `Content-Length` (a `ReadableStream` body would go out chunked, with
// no length, and get 411). A file over 10 MB or of a type outside the allowlist is refused here before
// sending; the server still decides, by the file's first bytes. `fetch` reports no upload progress, so the
// caller shows an indeterminate state in the control itself, never a navigation spinner.
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_TYPES, AVATAR_TYPES, type Attachment } from "@filigree/domain";

/** `message` is what to tell the user; null when the upload was cancelled (`signal`). */
export type UploadResult<T> = { ok: true; value: T } | { ok: false; message: string | null };

type Kind = { types: readonly string[]; what: string };
const ATTACHMENT: Kind = { types: ATTACHMENT_TYPES, what: "an image (PNG, JPEG, GIF, WebP), an MP4 or WebM video, or a PDF" };
const AVATAR: Kind = { types: AVATAR_TYPES, what: "a PNG, JPEG, GIF or WebP image" };

const megabytes = (bytes: number) => `${Math.floor(bytes / (1024 * 1024))} MB`;
const capitalised = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Why `file` cannot be sent as `kind`, or null. */
function refusal(file: File, kind: Kind): string | null {
  if (file.size > ATTACHMENT_MAX_BYTES) return `That file is over ${megabytes(ATTACHMENT_MAX_BYTES)}. Choose a smaller one.`;
  if (!kind.types.includes(file.type)) return `That file isn't ${kind.what}. Choose one that is.`;
  return null;
}

const LIMIT_MESSAGES: Record<string, string> = {
  user_uploads_per_hour: "You've reached this hour's uploads. Try again in an hour.",
  deployment_uploads_per_day: "This Filigree has reached today's uploads. Try again tomorrow.",
  monthly_uploads: "This Filigree has reached this month's uploads.",
  storage: "This Filigree's file storage is full.",
};

/** The message for a refused upload's status and body. */
function messageFor(status: number, body: { error?: unknown; limit?: unknown; maxBytes?: unknown }, kind: Kind): string {
  switch (status) {
    case 400:
      return body.error === "invalid_filename"
        ? "That file name can't be used. Rename the file and try again."
        : "The file didn't arrive whole. Try again.";
    case 411:
      return "The browser didn't send the file's size. Try again.";
    case 413:
      return `That file is over ${megabytes(typeof body.maxBytes === "number" ? body.maxBytes : ATTACHMENT_MAX_BYTES)}. Choose a smaller one.`;
    case 415:
      return `That file isn't ${kind.what}, whatever its name says.`;
    case 429:
    case 507:
      return (typeof body.limit === "string" ? LIMIT_MESSAGES[body.limit] : undefined) ?? "This Filigree has reached its upload limit.";
    case 501:
      return "File uploads are turned off on this Filigree.";
    case 503:
      return "Uploads can't be counted right now. Try again in a moment.";
    case 401:
      return "You're signed out. Sign in again to upload.";
    case 403:
      return "You can't add files here.";
    case 404:
      return "That issue isn't there any more.";
    case 409:
      return "Your previous picture is still uploading. Try again in a moment.";
    default:
      return FAILED;
  }
}

/** What a 2xx answer must hold to count as stored (a proxy or captive portal can answer 200 with a page). */
type Valid<T> = (body: Record<string, unknown>) => body is Record<string, unknown> & T;

const FAILED = "The upload failed. Try again in a moment.";

async function send<T>(
  url: string,
  method: "POST" | "PUT",
  file: File,
  kind: Kind,
  signal: AbortSignal,
  name: boolean,
  valid: Valid<T>,
): Promise<UploadResult<T>> {
  const refused = refusal(file, kind);
  if (refused !== null) return { ok: false, message: refused };
  const headers: Record<string, string> = { "content-type": file.type };
  if (name) headers["x-filename"] = encodeURIComponent(file.name);
  let res: Response;
  try {
    res = await fetch(url, { method, body: file, headers, signal });
  } catch {
    if (signal.aborted) return { ok: false, message: null };
    return { ok: false, message: "Filigree can't reach the server. Check your connection and try again." };
  }
  const parsed: unknown = await res.json().catch(() => null);
  const body = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  if (!res.ok) return { ok: false, message: capitalised(messageFor(res.status, body, kind)) };
  // A success whose body is not ours (not JSON, or not the stored row) is a failure: nothing to show for it.
  if (!valid(body)) return { ok: false, message: FAILED };
  return { ok: true, value: body };
}

/** Attaches `file` to the issue. The row also reaches every client by fan-out. */
export function uploadAttachment(workspaceId: string, issueId: string, file: File, signal: AbortSignal): Promise<UploadResult<Attachment>> {
  const url = `/api/w/${encodeURIComponent(workspaceId)}/issues/${encodeURIComponent(issueId)}/attachments`;
  return send<Attachment>(url, "POST", file, ATTACHMENT, signal, true, (b): b is Record<string, unknown> & Attachment => typeof b.id === "string" && b.id !== "");
}

/** Makes `file` the signed-in user's picture. `image` is its new URL. */
export function uploadAvatar(file: File, signal: AbortSignal): Promise<UploadResult<{ image: string }>> {
  return send<{ image: string }>("/api/me/avatar", "PUT", file, AVATAR, signal, false, (b): b is Record<string, unknown> & { image: string } => typeof b.image === "string" && b.image !== "");
}
