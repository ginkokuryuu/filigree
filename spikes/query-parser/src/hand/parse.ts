// Option 3: hand-written recursive descent, scannerless (reads characters).
//
// Grammar (the same language all three prototypes implement):
//   query   = _ [or] _ EOF
//   or      = and { _ "or" _ and }
//   and     = unary { sep ["and" sep] unary }        sep = whitespace or commas
//   unary   = "-" _ unary | primary
//   primary = "(" _ or _ ")" | field | quoted | word
//   field   = FIELD ":" _ ["-" _] value { _ "," _ value }
//   value   = quoted | vword                           (vword: a word that is not or/and)
//   word    = [^\s(),"] not starting with "-", one or more; a word "foo:" with an
//             unknown field name is free text.
//   quoted  = '"' { '\' any | [^"\\] } '"'
// Keywords or/and/me/empty are case-insensitive. Date fields take date items
// (`>now-7d`, `2026-01-01..2026-02-01`, `now`), checked by mkField.

import {
  QueryError, fieldOf, mkAnd, mkField, mkOr, mkRoot, unescapeQuoted,
  type ParseResult, type QueryNode,
} from "../ast.ts";

const WS = /\s/;
const WORD_STOP = /[\s(),"]/;

export function parseQuery(input: string): ParseResult {
  try {
    return { ok: true, ast: new Parser(input).parse() };
  } catch (e) {
    if (e instanceof QueryError) return { ok: false, error: { message: e.message, offset: e.offset } };
    throw e;
  }
}

class Parser {
  private s: string;
  private i = 0;
  constructor(s: string) {
    this.s = s;
  }

  parse(): QueryNode {
    this.ws();
    if (this.i >= this.s.length) return mkRoot(null);
    const node = this.or();
    this.ws();
    if (this.i < this.s.length) {
      if (this.s[this.i] === ")") throw new QueryError('")" has no matching "("', this.i);
      throw new QueryError(`unexpected "${this.s[this.i]}"`, this.i);
    }
    return node;
  }

  private ws(): void {
    while (this.i < this.s.length && WS.test(this.s[this.i]!)) this.i++;
  }
  private sep(): void {
    while (this.i < this.s.length && (WS.test(this.s[this.i]!) || this.s[this.i] === ",")) this.i++;
  }
  /** The keyword at the cursor, if a whole word `or`/`and` starts here. */
  private keyword(): "or" | "and" | null {
    const m = /^(or|and)(?=[\s()"]|$)/i.exec(this.s.slice(this.i, this.i + 4));
    return m ? (m[1]!.toLowerCase() as "or" | "and") : null;
  }
  private atTermStart(): boolean {
    const c = this.s[this.i];
    return c !== undefined && c !== ")" && c !== "," && this.keyword() === null;
  }

  private or(): QueryNode {
    const children = [this.and()];
    for (;;) {
      const save = this.i;
      this.ws();
      if (this.keyword() !== "or") { this.i = save; break; }
      this.i += 2;
      this.ws();
      if (!this.atTermStart()) throw new QueryError('expected a term after "or"', this.i);
      children.push(this.and());
    }
    return mkOr(children);
  }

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

  private unary(): QueryNode {
    if (this.s[this.i] === "-") {
      this.i++;
      this.ws();
      if (!this.atTermStart()) throw new QueryError('expected a term after "-"', this.i);
      return { kind: "not", child: this.unary() };
    }
    return this.primary();
  }

  private primary(): QueryNode {
    const c = this.s[this.i];
    if (c === "(") {
      const open = this.i++;
      this.ws();
      if (this.s[this.i] === ")") throw new QueryError("empty parentheses", open);
      if (!this.atTermStart()) throw new QueryError('expected a term after "("', this.i);
      const node = this.or();
      this.ws();
      if (this.s[this.i] !== ")") throw new QueryError(`missing ")" for the "(" at ${open}`, this.i);
      this.i++;
      return node;
    }
    if (c === '"') return { kind: "text", terms: [this.quoted()] };
    const start = this.i;
    const word = this.word();
    if (word === "") throw new QueryError(`unexpected "${c ?? "end"}"`, this.i);
    const colon = word.indexOf(":");
    const field = colon > 0 ? fieldOf(word.slice(0, colon)) : null;
    if (!field) return { kind: "text", terms: [word] };
    this.i = start + colon + 1; // re-read after "field:"
    return this.fieldValues(field, start);
  }

  private fieldValues(field: NonNullable<ReturnType<typeof fieldOf>>, start: number): QueryNode {
    const nameEnd = this.i;
    this.ws();
    let negated = false;
    if (this.s[this.i] === "-") {
      negated = true;
      this.i++;
      this.ws();
    }
    const items = [this.value(this.s.slice(start, nameEnd))];
    for (;;) {
      const save = this.i;
      this.ws();
      if (this.s[this.i] !== ",") { this.i = save; break; }
      this.i++;
      this.ws();
      items.push(this.value('","'));
    }
    return mkField(field, items, negated);
  }

  private value(after: string): { word: string; quoted: boolean; offset: number } {
    const offset = this.i;
    const c = this.s[this.i];
    if (c === '"') return { word: this.quoted(), quoted: true, offset };
    if (c === undefined || WORD_STOP.test(c) || c === "-" || this.keyword()) {
      throw new QueryError(`expected a value after ${after}`, this.i);
    }
    return { word: this.word(), quoted: false, offset };
  }

  private word(): string {
    const start = this.i;
    while (this.i < this.s.length && !WORD_STOP.test(this.s[this.i]!)) this.i++;
    return this.s.slice(start, this.i);
  }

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
