// The legend's colour keys: `LABEL_COLORS` from @filigree/domain, the one list a label's and a project's
// `color` are validated against. Each key has a `--label-<key>` token (light and dark) in index.css.
import { LABEL_COLORS, PROJECT_COLORS, projectColorOf, type LabelColor } from "@filigree/domain";

export const LABEL_KEYS = LABEL_COLORS;

export type LabelKey = LabelColor;

/** The keys the project colour picker offers: every key but grey, which reads as "no colour". */
export const PROJECT_KEYS = PROJECT_COLORS;

/**
 * A project's swatch: its stored colour, else (a project from before colours were stored) a stable hash
 * of its id, the same on every device. One key per project, so the legend keeps one colour per meaning.
 */
export function projectSwatch(project: { id: string; color?: LabelColor | null | undefined }): LabelKey {
  return projectColorOf(project);
}

/** The CSS value of a key's swatch. */
export const swatchColor = (key: LabelKey): string => `var(--label-${key})`;
