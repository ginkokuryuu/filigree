# Query language

The search bar, saved views and the MCP search tool share one query language. `packages/query/src/parse.ts` is a
hand-written recursive-descent parser (decision 0007) with one method per rule below. Keep this file and the parser in
step: Task 3.7's Lezer grammar and serializer are checked against both.

## Grammar

```ebnf
query    = sep [ or ] sep EOF ;
or       = and { sep "or" sep and } ;
and      = unary { sep [ "and" sep ] unary } ;
unary    = "-" ws unary | primary ;
primary  = "(" sep or sep ")" | field | quoted | word ;
field    = FIELD ":" ws [ "-" ws ] value { ws "," ws value } ;
value    = quoted | vword ;
quoted   = '"' { "\" any | not-quote-or-backslash } '"' ;
word     = word-char { word-char } ;           (* anything but whitespace ( ) , " *)
vword    = a word that is not "or" or "and" and does not start with "-" ;
sep      = { whitespace | "," } ;
ws       = { whitespace } ;
```

- `or` binds looser than the implicit `and`: `a b or c` is `(a b) or c`.
- `or`, `and`, `me`, `empty` and field names are case-insensitive. Keywords are whole words: `order` is a word.
- `FIELD` is one of `project`, `assignee`, `state`, `label`, `priority`, `created`, `updated`, `reporter`.
- A `-` at the start of a term always means negation, so a date value never starts with one.

## Meaning

- **Groups.** A group of one collapses to its child. Adjacent free-text items merge into one `text` node. The empty
  query is `and[]`.
- **Fields.** A known field name glued to `:` starts a field (`state:Open` and `state: Open` are the same). `foo:` with
  an unknown name is a free-text word.
- **Field values.** An optional `-` right after the colon negates the whole field (`not(field)`). Values are a comma
  list (OR'd). A trailing comma in a value list is an error. A quoted value is always text: `"me"` is not `me`.
  Outside a field, `me` and `empty` are ordinary words.
- **Dates.** `created` and `updated` take one item written as a unit: `>now-7d`, `<2026-01-01`,
  `2026-01-01..2026-02-01`, `now-14d..now`, or a comma list of plain dates (`now`, `now-7d`, `2026-01-31`). Units are
  `h`, `d`, `w`, `m`. `now-7d` is `{ base: "now", offset: { amount: -7, unit: "d" } }`; `now` is the same with
  `amount: 0, unit: "d"`. A comparison or range cannot be part of a list.
  An ISO date must be a real calendar day: month 1-12 and a day within the month, with the leap-year rule (2024-02-29
  is accepted, 2026-02-29 and 2026-13-45 are `"..." is not a date` errors at the item's offset). An offset has 1-6
  digits; `now-1000000d` has more and is the same "is not a date" error. `now-0d` is `amount: 0`.
- **Quoted text.** A quoted phrase is one free-text term, and `\"` escapes a quote. An unterminated quote is an error
  at the opening `"`.
- **Commas.** Commas are separators wherever whitespace is: at the start or end of the query, inside parentheses, and
  between terms. Only inside a field's value list do they join values.

## Resolution

`resolveQuery` (`packages/query/src/resolve.ts`) turns the AST into a `ResolvedQuery` of IDs and epoch-ms ranges. The
client predicate and the SQL compiler only compare those, so they cannot disagree about names, time zones or ranges.

- **Names.** Matching is case-insensitive. `project:` matches a project key. `state:` matches every state of that name
  in every project. Label names are NFC-normalised (`labelNameKey`). `assignee:`/`reporter:` match a member's display
  name (NFC, case-insensitive) or, when no member's full name is that, its first word when exactly one member has it
  (members "Sam" and "Sam Lee": `Sam` is Sam); an ambiguous or unknown name matches nothing. `me` is the signed-in user. An unknown name yields an empty ID list, which matches nothing (under `-` it
  matches everything, as negation should).
- **Priority.** `none` 0, `urgent` 1, `high` 2, `medium` 3, `low` 4, as in the domain scale; an unknown name matches nothing.
- **`empty`.** `assignee: empty` is an issue with no assignee; `label: empty` an issue with no labels; `priority: empty`
  is priority `none` (0). Every issue has a project, a state and a reporter, so `project:`, `state:` and `reporter:` with
  `empty` match nothing. On `created`/`updated` the parser rejects `empty`; if one ever reaches the resolver it matches
  nothing. `empty` in a list adds to it: `assignee: me, empty`.
- **Issue keys in free text.** A term `KEY-n` (KEY a project key, case-insensitive) also matches the issue with that key;
  `KEY-n*` matches issues in that project whose number's digits start with `n`. Both still match as text.
- **Dates are UTC.** Plain ISO dates are UTC days (revisit if users ask for local time). Every date value becomes a
  half-open range `[from, to)` in epoch ms; a field matches when its timestamp is in any range. No range at all
  matches nothing.
  - `updated: 2026-01-01` is that whole day. A comma list is the union of its days. A relative item in a list or after
    `:` (`created: now`) is the UTC day containing that instant.
  - `>2026-01-01` is from the start of 2026-01-02; `<2026-01-01` is before 2026-01-01 00:00.
  - `a..b` with dates is from the start of day a through the end of day b (b inclusive). A relative endpoint is exact:
    `now-14d..now` includes `now` itself. A reversed range matches nothing.
  - `>now-7d` is strictly after now-7d; `<now-7d` is strictly before it.
  - Units: `h` hours, `d` days (24 h), `w` weeks (7 d), `m` calendar months in UTC with the day clamped
    (Mar 31 - 1m is Feb 28, or 29 in a leap year; the time of day is kept).
  - Open ends are `EPOCH_MIN`/`EPOCH_MAX` (the Date limits), so every bound is a finite number.
  - Defensive: an invalid ISO date (the parser already rejects them) matches nothing and never throws.

## Matching

Two compilers turn a `ResolvedQuery` into a match: `compileToPredicate` (`packages/query/src/compile-client.ts`, a
predicate over the local store) and the SQL + FTS5 compiler (Task 3.4). They must return the same issues (Task 3.5), so
each rule below says what both do.

- **Logic is two-valued.** A missing assignee or label counts as "not in the list", never as unknown, so
  `-assignee: ana` matches unassigned issues and `-label: bug` matches unlabelled ones. In SQL, guard every comparison
  on a nullable column (`assignee_id IS NOT NULL AND assignee_id IN (...)`) so `NOT` never meets a NULL.
- **Empty lists.** An empty `ids`/`values`/`ranges` list is false; `not` of it is true. `and[]` is true, `or[]` is false.
- **Fields.** `project`, `state`, `reporter`: the column is in `ids`. `assignee`: in `ids`, or unassigned when `none`.
  `label`: the issue carries any of `ids`, or has no labels when `none`. `priority`: in `values`. Dates:
  `from <= t < to` for any range.
- **Deleted and archived.** A deleted issue never matches. An archived issue matches only with `includeArchived` (server
  search, Task 3.6). Both are checked outside the query, so negation never brings them back.
- **Free text.** Text matches the issue's title and description, tokenized like FTS5 `unicode61 remove_diacritics 2`
  (`tokenize`, a port of SQLite's own tables, `packages/query/src/tokenize.ts`). Every term must match.
  - A term ending in `*` is a prefix term; that `*` is removed before tokenizing. Any other `*`, quote or FTS5 operator
    is an ordinary separator.
  - A term that tokenizes to nothing (`!!!`, `*`) is dropped. A text node with no terms left is true (`-!!!` matches
    nothing).
  - One token: it is a token of the title or the description (a prefix term: some token starts with it).
  - Several tokens (`foo-bar`, `"foo bar"`): a phrase. The tokens are adjacent and in order within one column. A prefix
    term's last token is a prefix. FTS5: `"foo bar"` and `"foo ba" *`.
  - A term carrying an issue key (`WEB-12`) also matches that issue: same project and `String(number)` equal to the
    digits; with `*`, `String(number)` starts with them. Digits compare as text, so `WEB-012` names no issue. An issue
    with no number yet (a pending create, client only) never matches by key.

### The SQL + FTS5 compiler

`compileToSql` and `compileFacetSql` (`packages/query/src/compile-sql.ts`) follow the rules above in SQLite.

- `not` is pushed down to the leaves, so no `NOT` ever wraps a compound. Each leaf has a negative form that tests
  the NULL itself: `-assignee: ana` is `(i.assignee_id IS NULL OR i.assignee_id <> ?)`.
- `label:` is `i.id [NOT] IN (SELECT issue_id FROM issue_labels WHERE label_id = ?)`: the label's issues are listed
  once per clause and probed per candidate (the per-candidate `EXISTS` form cost 1.2 ms per clause over 5,000
  issues, Task 3.6). `issue_id` is never NULL, so `NOT IN` has no NULL trap. `empty` adds
  `NOT EXISTS (SELECT 1 FROM issue_labels WHERE issue_id = i.id)`.
- Dates compare the resolved epoch-ms bounds; an open end (`EPOCH_MIN`/`EPOCH_MAX`) is left out.
- Free text is an FTS5 string of double-quoted phrases, one per term (`"login" "bug"`, `"foo bar"`, `"cach" *`),
  built from `compileTerm`'s tokens, so no FTS5 operator in user text reaches FTS5. The plain terms of the query's
  top-level AND join `issues_fts f` (pinned first: `FROM issues_fts f CROSS JOIN issues i`, since SQLite reordered
  a plain join beside many negated terms and ran the MATCH per issue) and rank by `f.rank, i.id`; a term under `not` or `or`, or one carrying a key,
  is `i.rowid [NOT] IN (SELECT rowid FROM issues_fts WHERE issues_fts MATCH ?)`. A key alternative is
  `(i.project_id = ? AND CAST(i.number AS TEXT) = ?)` (prefix: `LIKE '<digits>%'`).
- Pages of `SEARCH_PAGE_SIZE` (50): with free text anywhere, `OFFSET` up to `SEARCH_MAX_OFFSET` (450, 10 pages of
  50); without, a keyset on `(updated_at DESC, id)`. `searchPaging(q)` is that rule, and the search API's cursors
  (Task 3.6) follow it. `withRank` also selects `f.rank AS search_rank` when the query ranks.
- Facets group by `+col`: the unary plus keeps SQLite from reading every issue through an index ordered by the
  column just to skip the GROUP BY sort.
- Known gap: FTS5 truncates a token longer than 32,768 bytes on index and query alike and `tokenize` does not, so
  a single word over 32 KB can match differently on the server and the client. Task 3.5 leaves it out of the parity
  test (`apps/worker/test/query-parity.test.ts`), which checks every other rule here on both compilers.

### The search bar's live list

While the user types in the web app's query bar, the list treats the free-text word that ends at the caret as a
prefix term (`cach` lists what `cach*` would), so a word finds its issues before it is complete (user ruling
2026-12-15). This is the web client's own transform before it compiles the query (`liveQuery`,
`apps/web/src/lib/display.ts`); the language does not change. The bar, the URL, a saved search, server search
(`archived=only` for "Include archived") and agents always use the query exactly as typed.

### Server search

The search API (Task 3.6) adds CPU guards of its own, below the parser's caps. The client compiler has none of them.
`archived=only` (Task 3.7) limits a search to archived issues and archived projects' issues (`i.archived_at IS NOT
NULL` or the project archived), paged as any search.

- `SERVER_SEARCH_MAX_TERMS` (12): terms counted as the parser counts them (`queryTerms`). More is a 400
  `{ error: { message: "Server search allows at most 12 terms", offset: 0 } }`.
- `SERVER_SEARCH_MAX_COSTLY_CLAUSES` (2): a costly clause is a subquery the compiled SQL evaluates per candidate issue,
  counted by `costlyClauses` from the compiler's own fragments: each `label:` value list (`label: a, b` is one), each
  `label: empty` lookup (so `label: a, empty` is two), each issue-key term (`WEB-12`, `WEB-1*`) wherever it is, and
  each free-text group under `not` or `or` (`-cache -sync` is two, `-(cache sync)` one). Free text in the
  top-level AND ranks through the FTS5 join and costs nothing; structured fields compare columns and cost nothing.
  The Worker's guard counts as if every name the query uses existed and no structured clause folded to a constant
  (`worstCaseCost`: every label and key project resolves; every `project:`, `state:`, `assignee:`, `reporter:`,
  `priority:` and date clause, relative ranges included, is taken as a real test), so the answer is the same for every
  caller and an upper bound of the real count. The host then counts the resolved query itself (`costlyClauses`) and
  refuses over the cap too. More is a 400
  `{ error: { message: "Server search allows at most 2 label filters, issue keys or negated/alternative text terms", offset: 0 } }`.
- `SERVER_SEARCH_MIN_PREFIX` (4): a free-text prefix term needs at least 4 characters in the token its `*` applies to
  (`cach*`, not `cac*`; `foo-bar*` is short too). FTS5 merges every token a prefix starts, and the costly-clause count
  sees none of it. An issue-key prefix (`WEB-1*`) is exempt: it counts as a costly clause. The web app's live bar,
  which filters in memory, is not held to it. Less is a 400
  `{ error: { message: "Server search needs at least 4 characters before * (in \"cac*\")", offset: 0 } }`.

The AST carries no source offsets, so these errors are at offset 0. The Worker route checks them before any object
request and the object checks them again before compiling.

### Cross-project relevance ordering (split workspaces)

When a workspace has dedicated per-project Durable Objects (`projects.host IS NOT NULL`, Task 4.3/4.4), `searchAcrossProjects`
queries each host in parallel (capped at 40 hosts per invocation to stay under Cloudflare's 50-subrequest limit) and merges
pages by sort key. For `sort=relevance`, each host computes SQLite FTS5 `bm25()` against its own local corpus statistics
(document count and term frequencies), so cross-host relevance ranking is approximate rather than globally normalized.
Date (`updated`, `created`), `priority`, and `key` sorts are exact across hosts.

## Errors

The parser stops at the first error and reports `{ message, offset }`, with `0 <= offset <= input.length`. The message
is written where the error happens: `expected a value after state:`, `missing ")" for the "(" at 0`,
`")" has no matching "("`, `unterminated quote`, `"yesterday" is not a date (use 2026-01-31, now or now-7d)`.
`parseQuery` never throws.

Two size caps (Task 3.6), checked by the parser so the client and the server refuse the same queries:

- `QUERY_MAX_LENGTH` (1000): a longer query is `the query is longer than 1000 characters`, at offset 1000.
- `QUERY_MAX_TERMS` (32): each field value (`state: a, b` is two) and each free-text term (a word or a quoted
  phrase) is a term; the one past the cap is `the query has more than 32 terms`, at its start.

## Refinements to decision 0007

- Calendar validity and the 6-digit cap on relative offsets are checked by the parser (see Dates), so later stages can assume valid dates.
- Commas are separators at the start and end of a query and around `or`/`and` and inside parentheses (`,a`, `a,`,
  `(a,)`, `a, or b`). The spike accepted them only between terms, so `a,` was an error while `a, b` was fine.
- `or`/`and` are recognised as keywords when followed by a comma as well as whitespace, a parenthesis or a quote.
