import { z } from "zod";
import { LABEL_COLORS, PRIORITIES } from "./entities";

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

/** The form two label names are compared in: equal keys are the same name (Task 3.2 resolves labels by it). */
export function labelNameKey(name: string): string {
  return name.trim().toLowerCase();
}
