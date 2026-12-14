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
