// Task 3.3: the free-text tokenizer of the client compiler. It mirrors SQLite FTS5's
// `unicode61 remove_diacritics 2` tokenizer, which the server's search index uses (Task 3.4), so a term
// matches the same issues on both sides (checked against real FTS5 in Task 3.5).
//
// Ported from SQLite 3.54.0 (tag version-3.54.0): ext/fts5/fts5_tokenize.c (fts5UnicodeTokenize, the default
// categories "L* N* Co") and ext/fts5/fts5_unicode2.c (sqlite3Fts5UnicodeCategory, sqlite3Fts5UnicodeFold,
// fts5_remove_diacritic, sqlite3Fts5UnicodeIsdiacritic). fts5_unicode2.c is generated from an old Unicode
// release and its tables are byte-identical in 3.31.0, 3.40.0, 3.45.0 and 3.54.0. The tables below are that
// file's data: TOKEN_RUNS is derived from its category tables; the fold tables are copied as they are.
//
// SQLite's behaviour, not Unicode's, is the reference, where the two differ:
// - A codepoint the old tables do not list (category 0, e.g. most emoji after Unicode 6.1, U+1F774 onwards)
//   counts as a token character, because unicode61 always sets category 0 in its token-category mask.
// - Case folding covers only the BMP plus Deseret (U+10400..U+10427).
// - Diacritics fold with SQLite's table, not NFD: it keeps ø and ł (as NFD does), but also keeps the Greek
//   tonos and Cyrillic й/ё, which NFD would strip, and folds ς -> σ and ſ -> s (checked against SQLite 3.54.0).
// - A combining mark in U+0300..U+0331 (the table's diacritics) inside a token is dropped; at the start of a
//   token it is a separator. A lone surrogate is a separator (SQLite receives it as U+FFFD).

/**
 * Token-character runs, as alternating (gap, length) pairs: run k is [start, start + length), with start
 * the previous run's end plus gap. Everything outside a run is a separator.
 */
// prettier-ignore
const TOKEN_RUNS = [
  48,10,7,26,6,26,47,1,7,2,1,1,3,2,1,3,1,23,1,31,1,458,4,12,14,5,7,1,1,1,129,5,1,8,1,5,2,1,1,110,1,139,8,208,6,41,2,4,1,
  1,55,43,2,11,5,1,22,2,2,43,21,10,4,2,1,99,1,1,15,2,7,15,2,1,14,1,1,1,1,30,27,91,11,58,9,2,4,28,4,1,9,1,3,1,5,2,15,26,
  3,2,1,133,27,1,4,54,3,1,18,1,7,10,4,10,1,16,3,56,1,1,7,2,2,2,3,9,1,10,2,14,2,6,2,5,3,56,1,1,5,4,2,2,3,3,1,30,2,3,1,11,
  3,56,1,1,8,1,3,1,3,20,2,12,2,15,3,56,1,1,7,2,2,2,3,8,2,10,2,12,1,17,1,59,5,3,3,1,4,9,1,27,8,6,3,58,7,1,3,1,4,7,2,11,2,
  27,1,2,2,56,1,1,7,1,3,1,4,7,2,11,2,30,2,58,7,1,3,1,4,9,1,10,2,21,1,8,2,70,1,4,6,1,1,1,8,18,3,60,1,2,7,4,1,7,9,10,2,85,
  1,2,6,1,2,11,6,51,31,20,12,49,23,5,11,1,36,1,15,1,13,80,20,11,6,6,4,4,3,1,3,2,7,3,4,13,12,1,1,10,6,91,1,609,12,39,10,
  102,1,620,2,17,1,26,2,78,3,36,3,29,5,27,2,30,2,64,35,1,4,1,1,34,15,154,1,118,12,4,12,4,1,3,2,106,17,7,2,20,34,23,5,2,
  2,53,10,1,29,2,1,32,7,1,6,82,5,47,17,21,35,3,3,30,13,56,14,8,4,36,20,3,5,62,2,64,8,8,25,4,1,4,3,203,39,21,4,445,1,1,3,
  11,3,13,3,13,3,13,2,1,101,5,6,10,5,11,5,17,26,22,33,15,2,1,4,1,2,10,1,1,3,5,6,1,1,1,1,1,1,4,1,11,2,4,5,5,4,1,1,64,612,
  12,39,25,11,81,78,22,512,1,117,30,953,3,10,395,6,4,3,7,4,1,2,112,1,14,1,96,79,1,12,68,26,1,89,12,214,26,12,4,5,3,25,9,
  7,5,2,5,3,89,4,3,1,90,1,148,2,4,10,32,36,28,31,11,30,8,1,15,32,10,39,15,63,1,256,6592,64,22160,55,55,2,269,3,95,16,32,
  1,80,8,8,23,9,2,103,2,119,1,3,1,4,1,23,9,10,4,58,4,8,2,50,17,9,2,16,18,6,3,43,10,23,13,11,1,32,4,47,27,16,2,73,14,12,
  1,8,2,14,4,23,3,1,1,52,1,1,3,2,2,5,2,1,1,28,2,11,7,3,2,236,11,11282,1,894,2,126,2,1022,1,6942,1,10,1,136,16,380,2,188,
  2,2,26,6,7,9,35,1,19,1,4,147,1,1,15,10,7,26,6,26,11,122,7,1,7,10,5,258,3,52,9,57,17,6,12,52,46,417,1,48,1,1158,1,199,
  1,31,1,193,3,1,2,5,4,40,3,4,1,16,9,38,1,185,7,1216,3,53,22,50,3,45,18,62,3,36,14,11,4,60,3,48,14,4,4,1250,13,3512,4,
  19165,46,16,4,24685,246,10,39,2,181,34,70,186,87,874,1,25,1,31,1,25,1,31,1,25,1,31,1,25,1,31,1,25,1,5932,2,270,44,4,
  100,12,15,2,14,2,15,1,15,48,31,1,60,4,43,75,29,13,43,5,9,7,2,174,33,15,6,1,70,3,20,12,37,1,5,21,17,15,63,1,1,1,182,1,
  4,3,62,2,4,12,24,147,70,4,11,48,70,58,116,788621,1,30,96,128,240,196112,
];

/** The run bounds as absolute codepoints: even index a run start, odd index a run end (exclusive). */
const BOUNDS = (() => {
  const b = new Int32Array(TOKEN_RUNS.length);
  let at = 0;
  for (let k = 0; k < TOKEN_RUNS.length; k++) b[k] = at += TOKEN_RUNS[k]!;
  return b;
})();

const ASCII_ALNUM = (() => {
  const a = new Uint8Array(128);
  for (let c = 0; c < 128; c++) a[c] = (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) ? 1 : 0;
  return a;
})();

/** sqlite3Fts5UnicodeCategory checked against "L* N* Co" (category 0 included, as unicode61 does). */
function isTokenChar(cp: number): boolean {
  if (cp < 128) return ASCII_ALNUM[cp] === 1;
  // A lone surrogate reaches SQLite as U+FFFD (the UTF-8 encoder replaces it), a separator.
  if (cp >= 0xd800 && cp <= 0xdfff) return false;
  // The number of bounds <= cp; odd means cp is inside a run.
  let lo = 0;
  let hi = BOUNDS.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (BOUNDS[mid]! <= cp) lo = mid + 1;
    else hi = mid;
  }
  return (lo & 1) === 1;
}

/** sqlite3Fts5UnicodeIsdiacritic. */
function isDiacritic(cp: number): boolean {
  if (cp < 768 || cp > 817) return false;
  return cp < 800 ? ((0x08029fdf >>> (cp - 768)) & 1) === 1 : ((0x000361f8 >>> (cp - 800)) & 1) === 1;
}

// fts5_remove_diacritic's tables. aChar: "_" is '\0' (the character is dropped), an uppercase letter is the
// lowercase one with HIBIT (folded only with remove_diacritics 2, which is what we mirror).
// prettier-ignore
const DIA = [
  0,1797,1848,1859,1891,1928,1940,1995,2024,2040,2060,2110,2168,2206,2264,2286,2344,2383,2472,2488,2516,2596,2668,
  2732,2782,2842,2894,2954,2984,3000,3028,3336,3456,3696,3712,3728,3744,3766,3832,3896,3912,3928,3944,3968,4008,4040,
  4056,4106,4138,4170,4202,4234,4266,4296,4312,4344,4408,4424,4442,4472,4488,4504,6148,6198,6264,6280,6360,6429,6505,
  6529,61448,61468,61512,61534,61592,61610,61642,61672,61688,61704,61726,61784,61800,61816,61836,61880,61896,61914,
  61948,61998,62062,62122,62154,62184,62200,62218,62252,62302,62364,62410,62442,62478,62536,62554,62584,62604,62640,
  62648,62656,62664,62730,62766,62830,62890,62924,62974,63032,63050,63082,63118,63182,63242,63274,63310,63368,63390,
];
const DIA_CHAR = "_aceinouyyacdeeghijklnorstuuwyzouaiouUAgkoOjgnAaeiorusthaeOoOy________abCddEeEfghhiIklLlmnOprRrsStuUvwwxyzhtwyaAAAeEEioOOOuUUy";

/** fts5_remove_diacritic(c, bComplex = 1). */
function removeDiacritic(c: number): number {
  const key = (c << 3) | 7;
  let res = 0;
  let lo = 0;
  let hi = DIA.length - 1;
  while (hi >= lo) {
    const mid = (hi + lo) >> 1;
    if (key >= DIA[mid]!) {
      res = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  const entry = DIA[res]!;
  if (c > (entry >> 3) + (entry & 7)) return c;
  const ch = DIA_CHAR.charCodeAt(res);
  return ch === 95 /* _ */ ? 0 : ch < 97 ? ch + 32 : ch;
}

// sqlite3Fts5UnicodeFold's tables: aEntry as (iCode, flags, nRange) triples, and aiOff.
// prettier-ignore
const FOLD = [
  65,14,26,181,64,1,192,14,23,216,14,7,256,1,48,306,1,6,313,1,16,330,1,46,376,116,1,377,1,6,383,104,1,385,50,1,386,1,
  4,390,44,1,391,0,1,393,42,2,395,0,1,398,32,1,399,38,1,400,40,1,401,0,1,403,42,1,404,46,1,406,52,1,407,48,1,408,0,1,
  412,52,1,413,54,1,415,56,1,416,1,6,422,60,1,423,0,1,425,60,1,428,0,1,430,60,1,431,0,1,433,58,2,435,1,4,439,62,1,440,
  0,1,444,0,1,452,2,1,453,0,1,455,2,1,456,0,1,458,2,1,459,1,18,478,1,18,497,2,1,498,1,4,502,122,1,503,134,1,504,1,40,
  544,110,1,546,1,18,570,70,1,571,0,1,573,108,1,574,68,1,577,0,1,579,106,1,580,28,1,581,30,1,582,1,10,837,36,1,880,1,
  4,886,0,1,902,18,1,904,16,3,908,26,1,910,24,2,913,14,17,931,14,9,962,0,1,975,4,1,976,140,1,977,142,1,981,146,1,982,
  144,1,984,1,24,1008,136,1,1009,138,1,1012,130,1,1013,128,1,1015,0,1,1017,152,1,1018,0,1,1021,110,3,1024,34,16,1040,
  14,32,1120,1,34,1162,1,54,1216,6,1,1217,1,14,1232,1,88,1329,22,38,4256,66,38,4295,66,1,4301,66,1,7680,1,150,7835,
  132,1,7838,96,1,7840,1,96,7944,150,8,7960,150,6,7976,150,8,7992,150,8,8008,150,6,8025,151,8,8040,150,8,8072,150,8,
  8088,150,8,8104,150,8,8120,150,2,8122,126,2,8124,148,1,8126,100,1,8136,124,4,8140,148,1,8152,150,2,8154,120,2,8168,
  150,2,8170,118,2,8172,152,1,8184,112,2,8186,114,2,8188,148,1,8486,98,1,8490,92,1,8491,94,1,8498,12,1,8544,8,16,8579,
  0,1,9398,10,26,11264,22,47,11360,0,1,11362,88,1,11363,102,1,11364,90,1,11367,1,6,11373,84,1,11374,86,1,11375,80,1,
  11376,82,1,11378,0,1,11381,0,1,11390,78,2,11392,1,100,11499,1,4,11506,0,1,42560,1,46,42624,1,24,42786,1,14,42802,1,
  62,42873,1,4,42877,76,1,42878,1,10,42891,0,1,42893,74,1,42896,1,4,42912,1,10,42922,72,1,65313,14,26,
];
// prettier-ignore
const FOLD_OFF = [
  1,2,8,15,16,26,28,32,37,38,40,48,63,64,69,71,79,80,116,202,203,205,206,207,209,210,211,213,214,217,218,219,775,7264,
  10792,10795,23228,23256,30204,54721,54753,54754,54756,54787,54793,54809,57153,57274,57921,58019,58363,61722,65268,
  65341,65373,65406,65408,65410,65415,65424,65436,65439,65450,65462,65472,65476,65478,65480,65482,65488,65506,65511,
  65514,65521,65527,65528,65529,
];

/** sqlite3Fts5UnicodeFold(c, eRemoveDiacritic = 2). 0 means the character is dropped. */
function fold(c: number): number {
  if (c < 128) return c >= 65 && c <= 90 ? c + 32 : c;
  if (c < 65536) {
    let res = 0;
    let lo = 0;
    let hi = FOLD.length / 3 - 1;
    while (hi >= lo) {
      const mid = (hi + lo) >> 1;
      if (c >= FOLD[mid * 3]!) {
        res = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    const code = FOLD[res * 3]!;
    const flags = FOLD[res * 3 + 1]!;
    let ret = c;
    if (c < code + FOLD[res * 3 + 2]! && (1 & flags & (code ^ c)) === 0) ret = (c + FOLD_OFF[flags >> 1]!) & 0xffff;
    return removeDiacritic(ret);
  }
  if (c >= 66560 && c < 66600) return c + 40;
  return c;
}

/** Codepoints per String.fromCodePoint call: spreading a whole token would overflow the stack on a long one. */
const CHUNK = 4096;

function foldToken(text: string, start: number, end: number): string {
  let out = "";
  const cps: number[] = [];
  for (let i = start; i < end; ) {
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    const f = fold(cp);
    if (f === 0) continue;
    cps.push(f);
    if (cps.length === CHUNK) {
      out += String.fromCodePoint(...cps);
      cps.length = 0;
    }
  }
  return out + String.fromCodePoint(...cps);
}

/**
 * Split text into FTS5 unicode61 tokens: lowercase, diacritics removed (SQLite's table), token characters
 * L*, N* and Co (and what SQLite's tables leave unlisted), everything else a separator.
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const cp = text.codePointAt(i)!;
    if (!isTokenChar(cp)) {
      i += cp > 0xffff ? 2 : 1;
      continue;
    }
    // A token starts at i and runs over token characters and (after its first character) diacritics.
    const start = i;
    let ascii = true;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c < 128) {
        if (ASCII_ALNUM[c] === 0) break;
        i++;
        continue;
      }
      const cp2 = text.codePointAt(i)!;
      if (!isTokenChar(cp2) && !isDiacritic(cp2)) break;
      ascii = false;
      i += cp2 > 0xffff ? 2 : 1;
    }
    const token = ascii ? text.slice(start, i).toLowerCase() : foldToken(text, start, i);
    if (token) tokens.push(token);
  }
  return tokens;
}
