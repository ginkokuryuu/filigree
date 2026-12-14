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
  name (NFC, case-insensitive) or its first word when exactly one member has it; an ambiguous or unknown name matches
  nothing. `me` is the signed-in user. An unknown name yields an empty ID list, which matches nothing (under `-` it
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

## Errors

The parser stops at the first error and reports `{ message, offset }`, with `0 <= offset <= input.length`. The message
is written where the error happens: `expected a value after state:`, `missing ")" for the "(" at 0`,
`")" has no matching "("`, `unterminated quote`, `"yesterday" is not a date (use 2026-01-31, now or now-7d)`.
`parseQuery` never throws.

## Refinements to decision 0007

- Calendar validity and the 6-digit cap on relative offsets are checked by the parser (see Dates), so later stages can assume valid dates.
- Commas are separators at the start and end of a query and around `or`/`and` and inside parentheses (`,a`, `a,`,
  `(a,)`, `a, or b`). The spike accepted them only between terms, so `a,` was an error while `a, b` was fine.
- `or`/`and` are recognised as keywords when followed by a comma as well as whitespace, a parenthesis or a quote.
