// The type allowlist (Task 2.3, decision 0006): an upload's type is read from its first bytes, never
// from the declared `Content-Type` or the file name, and only these types are stored. SVG, HTML and
// anything else a browser could run from our origin are refused whatever they claim to be.
import type { AttachmentType } from "@filigree/domain";

/** Bytes read before sniffing: enough for every signature below, the WebM DocType included. */
export const SNIFF_BYTES = 64;

const ascii = (s: string): number[] => [...s].map((ch) => ch.charCodeAt(0));

function startsWith(bytes: Uint8Array, signature: readonly number[], at = 0): boolean {
  if (bytes.length < at + signature.length) return false;
  return signature.every((b, i) => bytes[at + i] === b);
}

function contains(bytes: Uint8Array, needle: readonly number[]): boolean {
  for (let i = 0; i + needle.length <= bytes.length; i++) if (startsWith(bytes, needle, i)) return true;
  return false;
}

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const GIF87 = ascii("GIF87a");
const GIF89 = ascii("GIF89a");
const RIFF = ascii("RIFF");
const WEBP = ascii("WEBP");
const PDF = ascii("%PDF-");
const EBML = [0x1a, 0x45, 0xdf, 0xa3];
const WEBM_DOCTYPE = ascii("webm");
const FTYP = ascii("ftyp");
/** ISO base media brands that are MP4 video. Others (QuickTime `qt  `, HEIF `heic`, audio `M4A `) are refused. */
const MP4_BRANDS = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "dash", "mmp4", "MSNV"]);

/** The allowlisted type `head` (a file's first bytes, up to `SNIFF_BYTES`) begins with, or null. */
export function sniff(head: Uint8Array): AttachmentType | null {
  if (startsWith(head, PNG)) return "image/png";
  if (startsWith(head, JPEG)) return "image/jpeg";
  if (startsWith(head, GIF87) || startsWith(head, GIF89)) return "image/gif";
  if (startsWith(head, RIFF) && startsWith(head, WEBP, 8)) return "image/webp";
  if (startsWith(head, PDF)) return "application/pdf";
  // Matroska shares WebM's EBML magic; only the `webm` DocType is WebM.
  if (startsWith(head, EBML) && contains(head, WEBM_DOCTYPE)) return "video/webm";
  if (startsWith(head, FTYP, 4) && head.length >= 12) {
    const brand = String.fromCharCode(...head.subarray(8, 12));
    if (MP4_BRANDS.has(brand)) return "video/mp4";
  }
  return null;
}

/** Whether the type shows inline (an image) rather than as a download. */
export function isImage(type: string): boolean {
  return type.startsWith("image/");
}
