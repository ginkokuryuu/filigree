# Error messages (Peggy: wrapper maps `expected`; Chevrotain: default messages)

| Input | Parser | Offset | Message |
|---|---|---|---|
| `login "bug` | hand | 6 | unterminated quote |
| `login "bug` | peggy | 6 | unterminated quote |
| `login "bug` | chevrotain | 6 | unterminated quote |
| `state:` | hand | 6 | expected a value after state: |
| `state:` | peggy | 6 | expected a value after state: |
| `state:` | chevrotain | 6 | Expecting: one of these possible Token sequences: 1. [Quoted] 2. [Unterminated] 3. [Word] but found: '' |
| `updated: >` | hand | 9 | ">" is not a date (use 2026-01-31, now or now-7d) |
| `updated: >` | peggy | 9 | ">" is not a date (use 2026-01-31, now or now-7d) |
| `updated: >` | chevrotain | 9 | ">" is not a date (use 2026-01-31, now or now-7d) |
| `a b)` | hand | 3 | ")" has no matching "(" |
| `a b)` | peggy | 3 | ")" has no matching "(" |
| `a b)` | chevrotain | 3 | Redundant input, expecting EOF but found: ) |
| `(a or b` | hand | 7 | missing ")" for the "(" at 0 |
| `(a or b` | peggy | 7 | missing ")", found the end |
| `(a or b` | chevrotain | 7 | Expecting token of type --> RParen <-- but found --> '' <-- |
| `a or` | hand | 4 | expected a term after "or" |
| `a or` | peggy | 4 | expected a term, found the end |
| `a or` | chevrotain | 4 | Expecting: one of these possible Token sequences: 1. [Minus] 2. [LParen] 3. [FieldColon] 4. [Quoted] 5. [Unterminated] 6. [Word] but found: '' |
| `bug -` | hand | 5 | expected a term after "-" |
| `bug -` | peggy | 5 | expected a term, found the end |
| `bug -` | chevrotain | 5 | Expecting: one of these possible Token sequences: 1. [Minus] 2. [LParen] 3. [FieldColon] 4. [Quoted] 5. [Unterminated] 6. [Word] but found: '' |
| `state: Open,` | hand | 12 | expected a value after "," |
| `state: Open,` | peggy | 12 | expected a value after "," |
| `state: Open,` | chevrotain | 12 | Expecting: one of these possible Token sequences: 1. [Quoted] 2. [Unterminated] 3. [Word] but found: '' |
| `updated: yesterday` | hand | 9 | "yesterday" is not a date (use 2026-01-31, now or now-7d) |
| `updated: yesterday` | peggy | 9 | "yesterday" is not a date (use 2026-01-31, now or now-7d) |
| `updated: yesterday` | chevrotain | 9 | "yesterday" is not a date (use 2026-01-31, now or now-7d) |
| `or a` | hand | 0 | expected a term before "or" |
| `or a` | peggy | 0 | expected a term, found "o" |
| `or a` | chevrotain | 0 | Redundant input, expecting EOF but found: or |
