// The headers every stored file is served with (attachments and avatars, Task 2.3): the stored type, never
// sniffed again by the browser; a sandbox that runs nothing even if a file were navigated to; inline only
// for images; and immutable caching, since a file under one URL never changes. Plus single-range reads.
import { storedFileName } from "@filigree/domain";
import { isImage } from "./sniff";

export type ServedFile = { contentType: string; size: number; name: string };

/** A byte range of a file, as `FILES.get(key, { range })` takes it. */
export type ByteRange = { offset: number; length: number };

/** `filename*` per RFC 5987/8187: UTF-8, percent-encoded, with the characters `encodeURIComponent` leaves but the grammar forbids. */
function encodeFilename(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** The response headers for `file`, or for `range` of it (a 206). */
export function downloadHeaders(file: ServedFile, range: ByteRange | null = null): Headers {
  const headers = new Headers({
    "content-type": file.contentType,
    "content-length": String(range === null ? file.size : range.length),
    "x-content-type-options": "nosniff",
    "content-security-policy": "sandbox; default-src 'none'",
    // Cleaned again on the way out, for rows stored before names were (`storedFileName`).
    "content-disposition": `${isImage(file.contentType) ? "inline" : "attachment"}; filename*=UTF-8''${encodeFilename(storedFileName(file.name, file.contentType))}`,
    "cache-control": "private, max-age=31536000, immutable",
    "accept-ranges": "bytes",
  });
  if (range !== null) headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${file.size}`);
  return headers;
}

/**
 * The `Range` header of a request for a file of `size` bytes: null for none (or one this does not
 * honour, such as several ranges: the whole file is sent), `"unsatisfiable"` for a range past the end
 * (416), else the one byte range (`bytes=a-b`, `bytes=a-`, `bytes=-n`).
 */
export function parseRange(header: string | null | undefined, size: number): ByteRange | null | "unsatisfiable" {
  if (header === null || header === undefined) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (m === null) return null;
  const [, first, last] = m as unknown as [string, string, string];
  if (first === "" && last === "") return null;
  if (first === "") {
    // The last `n` bytes.
    const n = Number(last);
    if (n === 0 || size === 0) return "unsatisfiable";
    const length = Math.min(n, size);
    return { offset: size - length, length };
  }
  const start = Number(first);
  if (start >= size) return "unsatisfiable";
  const end = last === "" ? size - 1 : Math.min(Number(last), size - 1);
  if (end < start) return null;
  return { offset: start, length: end - start + 1 };
}
