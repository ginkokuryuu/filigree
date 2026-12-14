// Task 3.3: per-issue tokens for the client predicate. Descriptions go up to 100,000 characters, so the
// tokens are computed once per issue and again only when its title or description changes. The web
// store owns one cache (Task 3.7) and calls `forget` when an issue leaves it; its idle prewarm fills every
// title first (`warmTitle`, cheap), then the descriptions (`tokensOf`).

import { indexTokens, type IssueTokens, type QueryIssue } from "./compile-client";
import { tokenize } from "./tokenize";

export type TokenCache = {
  tokensOf(issue: QueryIssue): IssueTokens;
  /** Tokenizes the title only, if it is not cached for this text yet; `tokensOf` then adds the description. */
  warmTitle(issue: Pick<QueryIssue, "id" | "title">): void;
  forget(issueId: string): void;
};

/** Per issue: each column's text and tokens (the description's once computed), and both as `IssueTokens`. */
type Entry = {
  title: string;
  titleTokens: string[];
  description: string | null;
  descriptionTokens: string[] | null;
  tokens: IssueTokens | null;
};

export function createTokenCache(): TokenCache {
  const entries = new Map<string, Entry>();
  // One string object per distinct token across the cache: less memory, and a prefix search over 10,000
  // issues keeps touching the same few strings instead of a separate copy in each issue.
  const interned = new Map<string, string>();
  const intern = (tokens: string[]): string[] => {
    for (let k = 0; k < tokens.length; k++) {
      const t = tokens[k]!;
      const same = interned.get(t);
      if (same === undefined) interned.set(t, t);
      else tokens[k] = same;
    }
    return tokens;
  };
  return {
    // Arrow functions, so `cache.tokensOf` can be passed on unbound.
    tokensOf: (issue) => {
      const e = entries.get(issue.id);
      const sameTitle = e !== undefined && e.title === issue.title;
      const sameDescription = e !== undefined && e.descriptionTokens !== null && e.description === issue.description;
      if (sameTitle && sameDescription && e.tokens !== null) return e.tokens;
      // Only a changed (or missing) column is tokenized again.
      const title = sameTitle ? e.titleTokens : intern(tokenize(issue.title));
      const description = sameDescription ? e.descriptionTokens! : intern(tokenize(issue.description));
      const tokens = indexTokens(title, description);
      entries.set(issue.id, { title: issue.title, titleTokens: title, description: issue.description, descriptionTokens: description, tokens });
      return tokens;
    },
    warmTitle: (issue) => {
      const e = entries.get(issue.id);
      if (e !== undefined && e.title === issue.title) return;
      const titleTokens = intern(tokenize(issue.title));
      entries.set(issue.id, { title: issue.title, titleTokens, description: e?.description ?? null, descriptionTokens: e?.descriptionTokens ?? null, tokens: null });
    },
    forget: (issueId) => {
      entries.delete(issueId);
    },
  };
}
