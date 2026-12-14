// Hand-written recursive descent, scannerless (decision 0007). One method per rule of the EBNF in
// docs/query-language.md; keep the two in step. The parser stops at the first error.

import { QUERY_MAX_LENGTH } from "@filigree/domain";
import {
  QueryError, fieldOf, mkAnd, mkField, mkOr, mkRoot, unescapeQuoted,
  type Field, type ParseResult, type QueryNode,
} from "./ast";

const WS = /\s/;
const WORD_STOP = /[\s(),"]/;

/**
 * The longest query, in UTF-16 code units (Task 3.6; defined in @filigree/domain, which caps a saved search's query
 * at the same length). A longer one is a parse error at this offset, so the client and the server refuse the same
 * input: on the server every term becomes SQL that runs per candidate issue.
 */
export { QUERY_MAX_LENGTH };

/**
 * Most terms in a query: each field value (`state: a, b` is two) and each free-text term (a word or a quoted
 * phrase). The next one is a parse error at its start. Keeps every query inside SQLite's expression depth
 * limit (100 in workerd; 48 top-level `label:` terms already failed to prepare, Task 3.6). The server also caps
 * costly clauses and terms for CPU (SERVER_SEARCH_MAX_COSTLY_CLAUSES, SERVER_SEARCH_MAX_TERMS); the client does not.
 */
export const QUERY_MAX_TERMS = 32;

/**
 * The terms of a parsed query, counted as the parser counts them against QUERY_MAX_TERMS: each field value item
 * (a date range `a..b` is one item, though the AST holds both ends) and each free-text term.
 */
export function queryTerms(ast: QueryNode): number {
  switch (ast.kind) {
    case "and":
    case "or":
      return ast.children.reduce((n, c) => n + queryTerms(c), 0);
    case "not":
      return queryTerms(ast.child);
    case "field":
      return ast.op === ".." ? 1 : ast.values.length;
    case "text":
      return ast.terms.length;
  }
}

export function parseQuery(input: string): ParseResult {
  if (input.length > QUERY_MAX_LENGTH) {
    return { ok: false, error: { message: `the query is longer than ${QUERY_MAX_LENGTH} characters`, offset: QUERY_MAX_LENGTH } };
  }
  try {
    return { ok: true, ast: new Parser(input).query() };
  } catch (e) {
    if (e instanceof QueryError) return { ok: false, error: { message: e.message, offset: e.offset } };
    // Anything else is a bug in this file; report it as an error at the end rather than throw at the search bar.
    return { ok: false, error: { message: "internal parser error", offset: input.length } };
  }
}

type Item = { word: string; quoted: boolean; offset: number };

class Parser {
  private s: string;
  private i = 0;
  /** Terms read so far (QUERY_MAX_TERMS). */
  private terms = 0;
  constructor(s: string) {
    this.s = s;
  }

  /** Counts the term starting at `offset`; the one past QUERY_MAX_TERMS is an error there. */
  private term(offset: number): void {
    if (++this.terms > QUERY_MAX_TERMS) throw new QueryError(`the query has more than ${QUERY_MAX_TERMS} terms`, offset);
  }

  // query = sep [or] sep EOF
  query(): QueryNode {
    this.sep();
    if (this.i >= this.s.length) return mkRoot(null);
    const node = this.or();
    this.sep();
    if (this.i < this.s.length) {
      if (this.s[this.i] === ")") throw new QueryError('")" has no matching "("', this.i);
      throw new QueryError(`unexpected "${this.s[this.i]}"`, this.i);
    }
    return node;
  }

  private ws(): void {
    while (this.i < this.s.length && WS.test(this.s[this.i]!)) this.i++;
  }
  /** `sep`: whitespace or commas, any number. */
  private sep(): void {
    while (this.i < this.s.length && (WS.test(this.s[this.i]!) || this.s[this.i] === ",")) this.i++;
  }
  /** The keyword at the cursor, if a whole word `or`/`and` starts here. */
  private keyword(): "or" | "and" | null {
    const m = /^(or|and)(?=[\s,()"]|$)/i.exec(this.s.slice(this.i, this.i + 4));
    return m ? (m[1]!.toLowerCase() as "or" | "and") : null;
  }
  private atTermStart(): boolean {
    const c = this.s[this.i];
    return c !== undefined && c !== ")" && c !== "," && this.keyword() === null;
  }

  // or = and {"or" and}
  private or(): QueryNode {
    const children = [this.and()];
    for (;;) {
      const save = this.i;
      this.sep();
      if (this.keyword() !== "or") { this.i = save; break; }
      this.i += 2;
      this.sep();
      if (!this.atTermStart()) throw new QueryError('expected a term after "or"', this.i);
      children.push(this.and());
    }
    return mkOr(children);
  }

  // and = unary {sep ["and"] unary}
  private and(): QueryNode {
    const k = this.keyword();
    if (k) throw new QueryError(`expected a term before "${k}"`, this.i);
    const children = [this.unary()];
    for (;;) {
      const save = this.i;
      this.sep();
      if (this.keyword() === "and") {
        this.i += 3;
        this.sep();
        if (!this.atTermStart()) throw new QueryError('expected a term after "and"', this.i);
      }
      if (!this.atTermStart()) { this.i = save; break; }
      children.push(this.unary());
    }
    return mkAnd(children);
  }

  // unary = "-" unary | primary
  private unary(): QueryNode {
    if (this.s[this.i] === "-") {
      this.i++;
      this.ws();
      if (!this.atTermStart()) throw new QueryError('expected a term after "-"', this.i);
      return { kind: "not", child: this.unary() };
    }
    return this.primary();
  }

  // primary = "(" or ")" | field | quoted | word
  private primary(): QueryNode {
    const c = this.s[this.i];
    if (c === "(") return this.group();
    if (c === '"') {
      this.term(this.i);
      return { kind: "text", terms: [this.quoted()] };
    }
    const start = this.i;
    const word = this.word();
    if (word === "") throw new QueryError(`unexpected "${c ?? "end"}"`, this.i);
    const colon = word.indexOf(":");
    const name = colon > 0 ? fieldOf(word.slice(0, colon)) : null;
    if (!name) {
      this.term(start);
      return { kind: "text", terms: [word] };
    }
    this.i = start + colon + 1; // re-read after "field:"
    return this.field(name, start);
  }

  // group = "(" sep or sep ")"
  private group(): QueryNode {
    const open = this.i++;
    this.sep();
    if (this.s[this.i] === ")") throw new QueryError("empty parentheses", open);
    if (!this.atTermStart()) throw new QueryError('expected a term after "("', this.i);
    const node = this.or();
    this.sep();
    if (this.s[this.i] !== ")") throw new QueryError(`missing ")" for the "(" at ${open}`, this.i);
    this.i++;
    return node;
  }

  // field = FIELD ":" ws ["-" ws] value {ws "," ws value}
  private field(name: Field, start: number): QueryNode {
    const label = this.s.slice(start, this.i);
    this.ws();
    let negated = false;
    if (this.s[this.i] === "-") {
      negated = true;
      this.i++;
      this.ws();
    }
    const items: Item[] = [this.value(label)];
    for (;;) {
      const save = this.i;
      this.ws();
      if (this.s[this.i] !== ",") { this.i = save; break; }
      this.i++;
      this.ws();
      items.push(this.value('","'));
    }
    return mkField(name, items, negated);
  }

  // value = quoted | vword   (vword: a word that is not "or"/"and" and does not start with "-")
  private value(after: string): Item {
    const offset = this.i;
    const c = this.s[this.i];
    if (c === '"') {
      this.term(offset);
      return { word: this.quoted(), quoted: true, offset };
    }
    if (c === undefined || WORD_STOP.test(c) || c === "-" || this.keyword()) {
      throw new QueryError(`expected a value after ${after}`, this.i);
    }
    this.term(offset);
    return { word: this.word(), quoted: false, offset };
  }

  // word = [^\s(),"]+
  private word(): string {
    const start = this.i;
    while (this.i < this.s.length && !WORD_STOP.test(this.s[this.i]!)) this.i++;
    return this.s.slice(start, this.i);
  }

  // quoted = '"' { '\' any | [^"\\] } '"'
  private quoted(): string {
    const open = this.i++;
    let out = "";
    while (this.i < this.s.length) {
      const c = this.s[this.i]!;
      if (c === '"') {
        this.i++;
        return unescapeQuoted(out);
      }
      if (c === "\\" && this.i + 1 < this.s.length) {
        out += c + this.s[this.i + 1];
        this.i += 2;
      } else {
        out += c;
        this.i++;
      }
    }
    throw new QueryError("unterminated quote", open);
  }
}
