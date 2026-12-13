import { z } from "zod";
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_TYPES, LABEL_COLORS, PRIORITIES } from "./entities";
import { isValidProjectKey } from "./keys";
import type { Role } from "./roles";

export const issueTitle = z.string().trim().min(1).max(255);
export const issueDescription = z.string().max(100_000);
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
/** A sniffed attachment type (`ATTACHMENT_TYPES`). */
export const attachmentType = z.enum(ATTACHMENT_TYPES);
/** Bytes, 0 to `ATTACHMENT_MAX_BYTES`. */
export const attachmentSize = z.number().int().min(0).max(ATTACHMENT_MAX_BYTES);
