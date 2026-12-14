// Task 3.3: per-issue tokens for the client predicate. Descriptions go up to 100,000 characters, so the
// tokens are computed once per issue and again only when its title or description changes. The web
// store owns one cache (Task 3.7) and calls `forget` when an issue leaves it.

import { indexTokens, type IssueTokens, type QueryIssue } from "./compile-client";
import { tokenize } from "./tokenize";

export type TokenCache = { tokensOf(issue: QueryIssue): IssueTokens; forget(issueId: string): void };

export function createTokenCache(): TokenCache {
  // Per issue ID: the texts the tokens were computed from, and the tokens.
  const entries = new Map<string, { title: string; description: string; tokens: IssueTokens }>();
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
    // An arrow function, so `cache.tokensOf` can be passed on unbound.
    tokensOf: (issue) => {
      const e = entries.get(issue.id);
      const sameTitle = e !== undefined && e.title === issue.title;
      const sameDescription = e !== undefined && e.description === issue.description;
      if (sameTitle && sameDescription) return e.tokens;
      // Only the changed column is tokenized again.
      const title = sameTitle ? e.tokens.title : intern(tokenize(issue.title));
      const description = sameDescription ? e.tokens.description : intern(tokenize(issue.description));
      const tokens = indexTokens(title, description);
      entries.set(issue.id, { title: issue.title, description: issue.description, tokens });
      return tokens;
    },
    forget: (issueId) => {
      entries.delete(issueId);
    },
  };
}
