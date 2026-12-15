import { z } from "zod";
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_TYPES, LABEL_COLORS, PRIORITIES } from "./entities";
import { isValidProjectKey } from "./keys";
import type { Role } from "./roles";

export const issueTitle = z.string().trim().min(1).max(255);

/**
 * The most bytes of text (UTF-8) an issue's title and description hold together (Phase 3 final review, A-I2 follow-up):
 * the full-text index tokenizes both on every create and every title or description edit, and the old text again to
 * delete it, so the text is held to what one transaction can index within the CPU line (`TX_MAX_INDEXED_BYTES`, old and
 * new, in @filigree/sync, is twice this, so any edit of an issue within this cap fits). 50,000 ASCII characters, 25,000
 * two-byte ones, about 16,000 CJK.
 */
export const ISSUE_TEXT_MAX_BYTES = 50_000;

/** UTF-8 bytes of `s`, counted without encoding it (a lone surrogate counts 3, as `TextEncoder` writes U+FFFD). */
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** The one message for an issue's text over `ISSUE_TEXT_MAX_BYTES` (`bytes`: what it would hold), everywhere it is refused. */
export const issueTextTooLong = (bytes: number): string =>
  `An issue's title and description together hold at most ${ISSUE_TEXT_MAX_BYTES.toLocaleString("en-US")} bytes of text (UTF-8); this one would hold ${bytes.toLocaleString("en-US")}: shorten it`;

/** Why an issue with this title and description is too long (`issueTextTooLong`), or null. */
export function issueTextError(title: string, description: string): string | null {
  const bytes = utf8Length(title) + utf8Length(description);
  return bytes > ISSUE_TEXT_MAX_BYTES ? issueTextTooLong(bytes) : null;
}

/** At most `ISSUE_TEXT_MAX_BYTES` (with the title, which `issueTextError` and the server check together). */
export const issueDescription = z
  .string()
  .max(ISSUE_TEXT_MAX_BYTES)
  .superRefine((s, ctx) => {
    const bytes = utf8Length(s);
    if (bytes > ISSUE_TEXT_MAX_BYTES) ctx.addIssue({ code: "custom", message: issueTextTooLong(bytes) });
  });
/** 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
export const issuePriority = z.literal(PRIORITIES);

/** 1-100,000 characters, not only whitespace. Kept as written (leading spaces can be markdown). */
export const commentBody = z
  .string()
  .min(1)
  .max(100_000)
  .refine((s) => s.trim() !== "", { message: "comment is empty" });

/** 1-50 characters after trimming. Unique case-insensitively in a workspace (`labelNameKey`), checked by apply. */
export const labelName = z.string().trim().min(1).max(50);
/** A palette key, never a hex value. */
export const labelColor = z.enum(LABEL_COLORS);

/**
 * The form two label names are compared in: equal keys are the same name (Task 3.2 resolves labels by it).
 * NFC first, so "Café" typed composed or decomposed is one name.
 */
export function labelNameKey(name: string): string {
  return name.trim().normalize("NFC").toLowerCase();
}

/** 1-100 characters after trimming (the create-workspace form's first project takes the same rule). */
export const projectName = z.string().trim().min(1).max(100);
/** `isValidProjectKey`: 2-10 capital letters or digits, starting with a letter. */
export const projectKey = z.string().refine(isValidProjectKey, "invalid project key");
export const projectVisibility = z.enum(["workspace", "private"]);
/** A palette key, validated as a label's `color`. */
export const projectColor = labelColor;

export const ROLES = ["owner", "admin", "member", "viewer"] as const satisfies readonly Role[];
export const role = z.enum(ROLES);
/** The roles an invite link can grant: an owner is only ever made by another owner (`member.setRole`). */
export const inviteRole = z.enum(["admin", "member", "viewer"]);

/**
 * The longest search query, in UTF-16 code units (Task 3.6): a longer one is a parse error (`parseQuery` in
 * @filigree/query, which re-exports this), and a saved search's query is capped at the same length.
 */
export const QUERY_MAX_LENGTH = 1000;

/** A saved search's name: 1-100 characters after trimming. */
export const savedSearchName = z.string().trim().min(1).max(100);
/** A saved search's query string, kept as typed (even one that does not parse): at most `QUERY_MAX_LENGTH` characters. */
export const savedSearchQuery = z.string().max(QUERY_MAX_LENGTH);

/** C0 and C1 control characters and DEL. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * An attachment's file name, from the upload's `X-Filename`: 1-255 characters (code points), no control
 * characters and no path separators (`/`, `\`). Kept as written; it becomes the download's file name.
 */
export const attachmentName = z
  .string()
  .refine((s) => {
    const length = [...s].length;
    return length >= 1 && length <= 255;
  }, "a file name is 1-255 characters")
  .refine((s) => !CONTROL.test(s) && !s.includes("/") && !s.includes("\\"), "a file name has no control characters or path separators");
/** Bidirectional formatting characters (LRM, RLM, ALM, the embeddings and overrides, the isolates). */
const BIDI = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/gu;

/** The extensions each stored type may keep (lower case); the first is the one appended. */
const TYPE_EXTENSIONS: Record<string, readonly string[]> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg", "jpe"],
  "image/gif": ["gif"],
  "image/webp": ["webp"],
  "video/mp4": ["mp4", "m4v"],
  "video/webm": ["webm"],
  "application/pdf": ["pdf"],
};

/**
 * The name a stored file is kept and downloaded under (final review 2026-12-14): `name` without bidirectional
 * formatting or control characters (`invoice\u202efdp.bat` would show as `invoicetab.pdf`), and ending in an
 * extension of its sniffed `type`. A name whose extension does not match keeps it and gets the right one
 * appended (`invoice.bat` → `invoice.bat.pdf`), so the saved file opens as what it is, never as a script.
 * Trailing dots and spaces go (Windows drops them, which could expose the extension before them). At most 255
 * code points; an empty result is `file`. A type with no known extension leaves the name as cleaned.
 */
export function storedFileName(name: string, type: string): string {
  let clean = name.replace(BIDI, "").replace(CONTROLS, "").replace(/[. ]+$/u, "");
  if (clean === "") clean = "file";
  const extensions = TYPE_EXTENSIONS[type];
  if (extensions === undefined) return [...clean].slice(0, 255).join("");
  const dot = clean.lastIndexOf(".");
  const ext = dot > 0 ? clean.slice(dot + 1).toLowerCase() : "";
  if (extensions.includes(ext)) return [...clean].slice(0, 255).join("");
  const suffix = `.${extensions[0]}`;
  return [...clean].slice(0, 255 - suffix.length).join("") + suffix;
}

/** A sniffed attachment type (`ATTACHMENT_TYPES`). */
export const attachmentType = z.enum(ATTACHMENT_TYPES);
/** Bytes, 0 to `ATTACHMENT_MAX_BYTES`. */
export const attachmentSize = z.number().int().min(0).max(ATTACHMENT_MAX_BYTES);

/** Longest agent client name shown or stored (Task 3.9), in code points. */
export const AGENT_NAME_MAX = 50;

/**
 * An MCP agent's client name as shown and stored (Task 3.9): the `client_name` its dynamic registration chose,
 * which whoever registers picks freely. Bidirectional formatting and control characters go, whitespace runs
 * become one space, the ends are trimmed, and at most `AGENT_NAME_MAX` code points are kept. An empty result is
 * `Unnamed agent`. It is shown on the consent page and becomes `Actor.via` ("via …") on every change the agent makes.
 */
export function agentClientName(name: string | undefined): string {
  const clean = (name ?? "").replace(BIDI, "").replace(CONTROLS, " ").replace(/\s+/gu, " ").trim();
  const capped = [...clean].slice(0, AGENT_NAME_MAX).join("").trim();
  return capped === "" ? "Unnamed agent" : capped;
}
