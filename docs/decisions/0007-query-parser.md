# 0007: Query parser

Status: decided 2026-12-14 (spike + controller ruling); plan edits applied in commit `233ad0e`; user may override. Evidence: `spikes/query-parser/` (code, and raw results in `spikes/query-parser/results/`).

## Question

Which parser turns a search string into the Task 3.1 `QueryNode`, in both the Worker and the browser? The plan assumed Peggy. The client parses on every keystroke, inside a 16 ms frame that also runs a 10,000-issue filter (< 8 ms). The server has 10 ms of CPU per invocation. The parser ships in both the Worker bundle and the web bundle.

## Options

1. **Peggy 5.1.1.** A PEG grammar file, compiled to JS at build time (`peggy --format es`), never with `peg.generate` at runtime.
2. **Chevrotain 13.3.0.** A lexer plus an LL(k) parser written in TS (`EmbeddedActionsParser`), with no build step.
3. **Hand-written recursive descent** in TS, scannerless, with no dependencies.

All three implement one language and share `ast.ts` (the 3.1 types plus small builders). The spike fixed the language details that 3.1 leaves open (see the end of this record).

## What was measured

- **Correctness.** One test file runs every prototype: the eight 3.1 cases plus 15 more ASTs and 11 error offsets, 137 tests in all, and all pass. A three-way differential run of 20,000 random queries built from the language's pieces (`results/agree.txt`) found:
  - hand-written and Peggy agree on every outcome (same AST, or both an error);
  - Chevrotain differs on 167. Its lexer has no context, so a field name or keyword inside a value (`project: State:`, `State:project:x`) becomes its own token. Fixing that needs lexer modes or custom token matchers.
  - The run also caught one hand-written bug, which was then fixed: a leading comma produced an empty term.
  - 901 queries fail in every parser but at offsets one apart. Peggy reports the farthest failure; the hand-written parser reports where it stopped.
- **Error quality** (`results/errors.md`). The hand-written parser writes each message where the error happens (`expected a value after state:`, `missing ")" for the "(" at 0`). Peggy needs about 15 lines of wrapper that rebuild `expected` into a short message, plus `error()` calls in the grammar, and it has one trap: naming a rule (`Unary "term"`) hides the failure positions inside it, which moved the unbalanced-parenthesis offset from 7 to 0. Chevrotain's default messages list token types (`Expecting: one of these possible Token sequences: 1. [Quoted] …`), so it would need its own `errorMessageProvider`.
- **Speed.** Each parser was timed in its own Node 26 process, as bundled: 100,000 timed parses per input after 20,000 warm-up runs, 3 processes each, and the median process is shown. Node and Workers run the same V8; workerd itself was not measured.
- **Size.** esbuild 0.28.2 bundle (`--bundle --minify`, ESM, with runtime dependencies), then gzip -9. None of the bundles contains `eval` or `new Function`, both of which Workers forbids.
- **Cold start.** 25 fresh processes per bundle. "Module evaluation" is the time to `import` the bundle; the shared-helper baseline was 1.05 ms. Chevrotain builds its grammar (`performSelfAnalysis`) when the module loads.
- **Lezer fit.** A highlighter grammar of 29 lines (`src/lezer/query.grammar`, `@lezer/generator` 1.8.1, `@lezer/lr` 1.4.13; 1.4.14 is held back by the release-age gate) parses every case without error nodes, and its `Field` count matches the parser's on 23 of 24 inputs. The miss is `State:Open`: Lezer's literal tokens are case-sensitive, so case-insensitive field names need `$[sS]`-style character classes or an external specializer.

## Numbers

| | Hand-written | Peggy | Chevrotain |
|---|---|---|---|
| 3.1 tests (34 cases) | pass | pass | pass |
| Differential, 20,000 random queries: outcome differs from hand-written | — | 0 | 167 |
| Parse p50 / p99, spec example (95 chars) | 5.3 / 11.9 µs | 8.8 / 21.6 µs | 6.0 / 13.7 µs |
| Parse p50 / p99, 300-char query | 16.2 / 34.8 µs | 26.0 / 65.5 µs | 17.2 / 41.4 µs |
| Parse p50 / p99, every prefix of the 300-char query (typing it) | 10.0 / 26.2 µs | 16.5 / 50.1 µs | 19.0 / 54.5 µs |
| Bundle, minified / gzip (shared helpers alone: 2.0 / 1.0 KB) | 4.8 / **1.8 KB** | 11.8 / 4.4 KB | 113.4 / **31.2 KB** |
| Module evaluation p50 (baseline 1.05 ms) | 1.10 ms | 1.39 ms | **25.3 ms**; 20.3 with `skipValidations` |
| First parse in a fresh process, p50 | 1.3 ms | 2.1 ms | 2.2 ms |
| Source lines (excluding the shared `ast.ts`) | 191 | 51 grammar + 34 wrapper | 158 |
| Build step | none | grammar → JS | none |
| Runtime dependencies | none | none (the generated code stands alone) | 5 `@chevrotain/*` packages |
| Licence | — | MIT | Apache-2.0: MIT-compatible, but bundles must carry its notice |
| Releases (npm, at 2026-12-14) | — | 5.1.1 on 2026-10-20; 2 in the last 12 months; 35 open issues and PRs; types included, and `--dts` for the generated parser | 13.3.0 on 2026-12-09; 9 in the last 12 months, including majors 12 and 13 (March and July 2026); 26 open; types included |

Every parser's speed is far inside the budget: the worst p99, 65 µs, is under 1 % of the 8 ms client filter budget and of the 10 ms Worker limit. Speed does not decide between them.

## Decision

**Hand-written recursive descent** in `packages/query/src/parse.ts`.

- **Chevrotain is out.** It adds 31 KB gzip to both bundles and about 20 ms of module evaluation to every cold isolate and every page load, even with `skipValidations`. That is twice the Worker's 10 ms limit if it ever runs inside a request. Its context-free lexer disagreed with the other two parsers on 167 of 20,000 queries, its default error messages are not fit for a search bar, and it shipped two major versions in 2026.
- **Hand-written over Peggy.** It matched or beat Peggy on everything measured:
  - **size:** 1.8 against 4.4 KB gzip;
  - **evaluation:** +0.05 against +0.34 ms;
  - **speed:** about 1.6× faster at the same parse;
  - **messages:** written in place, with no wrapper, and without the named-rule offset trap;
  - **no build step.** `@filigree/query` exports `./src/index.ts` directly, so Peggy would need a generated `grammar.js` committed and checked as up to date (or plugins for Vite, wrangler and Vitest).

  Peggy's real advantage is that its grammar file is the spec, and so harder to get wrong. The differential run showed that risk is real: one hand-written bug, now fixed. Task 3.1 recovers that safety by keeping the EBNF in `docs/query-language.md` with one parse function per rule, and with a seeded random test (below). The spike's hand-written parser has already been checked against Peggy on 20,000 queries, so it is the starting point.
- **Task 3.7 still needs Lezer.** The parser stops at the first error, while a highlighter must keep going through half-typed input and incremental edits. Lezer also gives autocomplete the node under the cursor: `Field` → `FieldColon` tells it which field's values to suggest. The cost is about 1.4 KB gzip of parse tables, because `@codemirror/language` already depends on `@lezer/lr`. A `StreamLanguage` tokenizer would highlight, but it would give autocomplete no tree. Lezer cannot mirror the parser mechanically under any option, Peggy included: PEG ordered choice and LR are different formalisms. 3.7's test keeps the two in step.

## Plan edits needed

Applied in commit `233ad0e` (see Status).

- **Phase 3 preamble** (line "*Before starting: settle the query parser …*"). Replace with: *Query parser: hand-written recursive descent (decision 0007).*
- **Task 3.1 Files.** Change `packages/query/src/{grammar.peggy,ast.ts,parse.ts}` to `packages/query/src/{ast.ts,parse.ts}`. Keep `docs/query-language.md` and describe it as "the grammar spec in EBNF; `parse.ts` has one function per rule". No build script and no generated file.
- **Task 3.1 Tests.** Add:
  - `never throws`: 5,000 seeded random strings from the language's pieces, each giving `ok` or an error with `0 ≤ offset ≤ input.length`;
  - `error messages name what is missing`: `state:`, `(a or b`, `a b)`, an unterminated quote;
  - the spike's extra cases: case-insensitive `State:`, quoted `"me"` as text, stray commas as separators, `now-14d..now`, `<now-12h`.
- **Task 3.3:** no change. The 3.1 tests already cover what it relies on, and parsing on every keystroke costs ≤ 55 µs p99.
- **Task 3.7 Interfaces.** Change "Lezer grammar mirrors the Peggy grammar for highlighting" to "Lezer grammar mirrors the grammar in `docs/query-language.md` for highlighting; field names and `or`/`and`/`me`/`empty` are matched case-insensitively".
- **Task 3.7 Tests.** Add `every parity-case query has as many Lezer Field nodes as parseQuery finds fields` alongside the existing `without Lezer error nodes`.
- **Elsewhere in the plan:**
  - Tech Stack: "Peggy" becomes "a hand-written query parser";
  - File Structure, `query/src/`: drop `grammar.peggy`;
  - decisions table, "Query parser" row: **Decided: hand-written recursive descent**, 0007.
- **Spec §Search and query language, "Parser."** Change "Peggy or Chevrotain turns the string …" to "A hand-written recursive-descent parser turns the string …".

## Language details fixed by the spike (for `docs/query-language.md`)

*As built (Task 3.1, recorded at the Phase 3 final review): `docs/query-language.md` is the spec, and it refines this
list in its section "Refinements to decision 0007". A relative date is `{ base: "now", offset: { amount, unit } }`
(Task 3.1's AST), not `{ amount, unit }` as below. Commas are separators at the start and end of a query, around
`or`/`and` and inside parentheses (`,a`, `a,`, `(a,)`, `a, or b`), where the spike took them only between terms; `or`
and `and` are keywords before a comma too. The parser checks calendar validity (`2026-02-30` is an error) and caps a
relative offset at 6 digits, so later stages can assume valid dates.*

- **Grammar.** `query = or`; `or = and {"or" and}`; `and = unary {sep ["and"] unary}`; `unary = "-" unary | primary`; `primary = "(" or ")" | field | quoted | word`. `or` binds looser than the implicit `and`. `or`, `and`, `me`, `empty` and field names are case-insensitive. `sep` is whitespace or commas.
- **Groups.** A group of one collapses to its child. Adjacent free-text items merge into one `text` node. The empty query is `and[]`.
- **Fields.** A known field name glued to `:` starts a field (`state:Open` and `state: Open` are the same). `foo:` with an unknown name is a free-text word.
- **Field values.** An optional `-` right after the colon negates the whole field. Values are a comma list, and a trailing comma is an error. A quoted value is always text: `"me"` is not `me`.
- **Dates.** Date fields take one item written as a unit: `>now-7d`, `<2026-01-01`, `2026-01-01..2026-02-01`, `now-14d..now`, or a comma list of plain dates. `now-7d` is `{ amount: -7, unit: "d" }`, and `now` is `{ amount: 0, unit: "d" }`.
- **Quoted text.** A quoted phrase is one free-text term, and `\"` escapes a quote. An unterminated quote is an error at the opening `"`.
