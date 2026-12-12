import type { Op } from "./protocol";

/**
 * Maximum `rowsWritten` of a one-op transaction (decision 0003, Task 1.6 column).
 * For `issue.update` this means a one-field patch. Tasks 2.1, 3.4 and 3.8 raise it as their schema lands.
 */
export const ROWS_WRITTEN_BUDGET: Record<Op["kind"], number> = {
  "issue.create": 9,
  "issue.update": 6,
};

/** Maximum `rowsWritten` of an `issue.update` whose patch sets every field. */
export const ISSUE_UPDATE_ALL_FIELDS_BUDGET = 6;
