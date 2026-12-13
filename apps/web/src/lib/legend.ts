// The legend's colour keys: `LABEL_COLORS` from @filigree/domain, the one list a label's `color` is
// validated against. Each key has a `--label-<key>` token (light and dark) in index.css.
import { LABEL_COLORS, type LabelColor } from "@filigree/domain";

export const LABEL_KEYS = LABEL_COLORS;

export type LabelKey = LabelColor;

/** Swatches a project can take: every key but grey, which reads as "no colour" in the sidebar. */
const PROJECT_KEYS = LABEL_KEYS.filter((k) => k !== "grey");

/**
 * A project's swatch in the sidebar: one label key, derived from the project's id so it is the
 * same on every device and never changes. Projects carry no colour field yet; when one arrives, it
 * replaces this.
 */
export function projectSwatch(projectId: string): LabelKey {
  let h = 0;
  for (let i = 0; i < projectId.length; i++) h = (h * 31 + projectId.charCodeAt(i)) >>> 0;
  return PROJECT_KEYS[h % PROJECT_KEYS.length]!;
}
