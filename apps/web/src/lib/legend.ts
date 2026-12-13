// The legend's colour keys. Task 2.1 mirrors this list as `LABEL_COLORS` in @filigree/domain; each
// key has a `--label-<key>` token (light and dark) in index.css.
export const LABEL_KEYS = ["grey", "red", "orange", "amber", "olive", "green", "teal", "blue", "brown", "rose"] as const;

export type LabelKey = (typeof LABEL_KEYS)[number];

/** Swatches a project can take: every key but grey, which reads as "no colour" in the legend panel. */
const PROJECT_KEYS = LABEL_KEYS.filter((k) => k !== "grey");

/**
 * A project's swatch in the legend panel: one label key, derived from the project's id so it is the
 * same on every device and never changes. Projects carry no colour field yet; when one arrives, it
 * replaces this.
 */
export function projectSwatch(projectId: string): LabelKey {
  let h = 0;
  for (let i = 0; i < projectId.length; i++) h = (h * 31 + projectId.charCodeAt(i)) >>> 0;
  return PROJECT_KEYS[h % PROJECT_KEYS.length]!;
}
