/**
 * The one way text becomes words (docs/design/m1b-workspace.md, "Search: words"; decision 0073). The device uses it for
 * titles and the server for the index and its queries, so both agree on what a word is. Postgres's own splitting isn't
 * used: it takes `東京都の会議メモ` as one word.
 *
 * - Latin, Greek and Cyrillic letters are lower-cased and lose their accents; a small table folds the letters that
 *   don't come apart (ø, ł, đ, ß, æ, œ, ı, final σ). Cyrillic й stays й: it is a letter of its own, not и with a mark.
 * - Every other script keeps its marks, which are letters or vowels there: か and が stay apart. Korean syllables stay
 *   whole, and compatibility forms fold (ﬁ is fi, full-width Ａ is a).
 * - Scripts written without spaces (Chinese, Japanese, Thai, Lao, Khmer, Burmese) become their single characters and
 *   each pair of neighbours. A query for a longer stretch needs all its pairs, and is then checked as a phrase.
 * - Anything that isn't a letter, digit or mark ends a word: `user_id` is `user` and `id`, `v1.2.3` is `v1`, `2` and
 *   `3`. Words written in camel case are also kept in parts, so `getUserById` is found by `user`.
 *
 * Every word keeps where it came from in the original text, in UTF-16 units, so a match is marked in the right place
 * whatever folding did to its length.
 */

/** Raised whenever a change here would split or fold any text differently: the server then reads every page again. */
export const WORD_RULES = 1;
/** The longest query, in UTF-16 units. */
export const MAX_QUERY_CHARS = 200;
/** Words of a query past this many are dropped. */
export const MAX_QUERY_WORDS = 10;
/**
 * Words are cut to this many characters, in the index and in queries alike, so a query still finds a word longer than
 * this by its beginning. Postgres refuses a word over 2,046 bytes; this is at most 256.
 */
export const MAX_WORD = 64;

/** A word and where it is in the text it came from: `text.slice(start, end)`. */
export type Word = { readonly text: string; readonly start: number; readonly end: number };

/**
 * A stretch of letters and digits of one kind: a word (with its camel-case parts, when it has more than one), or a
 * stretch of a script written without spaces, as its characters.
 */
export type Piece = { readonly kind: "word"; readonly word: Word; readonly parts: readonly Word[] } | { readonly kind: "spaceless"; readonly units: readonly Word[] };

const MARK = /^\p{M}$/u;
const MARKS_ONLY = /^\p{M}+$/u;
const WORDISH = /^[\p{L}\p{N}]$/u;
const NOT_KEPT = /[^\p{L}\p{N}\p{M}]/gu;
const ALL_MARKS = /\p{M}/gu;
const SPACELESS = /^[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]$/u;
const STRIPPED = /^[\p{sc=Latin}\p{sc=Greek}\p{sc=Cyrillic}\p{sc=Common}\p{sc=Inherited}]$/u;
const UPPER = /^\p{Lu}$/u;
const LOWER = /^\p{Ll}$/u;
const ASCII_WORD = /^[A-Za-z0-9]$/;
/** Letters that don't come apart into a letter and an accent. */
const LETTERS: Readonly<Record<string, string>> = { ø: "o", ł: "l", đ: "d", ß: "ss", æ: "ae", œ: "oe", ı: "i", ς: "σ", ð: "d", þ: "th", ħ: "h" };
/** Letters that look like a letter with an accent but are letters of their own. */
const WHOLE: ReadonlySet<string> = new Set(["й"]);

/** A letter or digit with the marks after it: what it folds to, and its first character's kind. */
type Unit = { start: number; end: number; folded: string; base: string; spaceless: boolean };

function fold(source: string, base: string): string {
  const lower = source.toLowerCase();
  if (WHOLE.has(lower.normalize("NFC"))) return lower.normalize("NFC");
  let s = source.normalize("NFKD").toLowerCase();
  // Kana's spacing marks are in no script of their own, but belong to Japanese: they keep theirs.
  if (STRIPPED.test(base) && !SPACELESS.test(base)) s = s.replace(ALL_MARKS, "");
  let out = "";
  for (const c of s) out += LETTERS[c] ?? c;
  return out.replace(NOT_KEPT, "").normalize("NFC");
}

/** The text's runs of letters and digits, each as its units. */
function runs(text: string): Unit[][] {
  const out: Unit[][] = [];
  let run: Unit[] = [];
  const end = () => {
    if (run.length > 0) out.push(run);
    run = [];
  };
  let i = 0;
  while (i < text.length) {
    const ch = String.fromCodePoint(text.codePointAt(i)!);
    const next = i + ch.length;
    // A mark with no letter before it is left out; one after a letter was taken with it below.
    if (MARK.test(ch) || !WORDISH.test(ch)) {
      if (!MARK.test(ch)) end();
      i = next;
      continue;
    }
    let k = next;
    while (k < text.length) {
      const c = String.fromCodePoint(text.codePointAt(k)!);
      if (!MARK.test(c)) break;
      k += c.length;
    }
    const source = text.slice(i, k);
    const folded = source.length === 1 && ASCII_WORD.test(source) ? source.toLowerCase() : fold(source, ch);
    const last = run.at(-1);
    if (folded === "") {
      // Folds to nothing (a fraction's slash, say): it neither makes nor breaks a word.
    } else if (MARKS_ONLY.test(folded) && last !== undefined) {
      // A spacing mark that folds to a combining one, as half-width ﾞ does: it belongs to the letter before.
      last.folded = (last.folded + folded).normalize("NFC");
      last.end = k;
    } else {
      run.push({ start: i, end: k, folded, base: ch, spaceless: SPACELESS.test(ch) });
    }
    i = k;
  }
  end();
  return out;
}

const cut = (s: string): string => {
  if (s.length <= MAX_WORD) return s;
  return [...s].slice(0, MAX_WORD).join("");
};

/** Where camel case starts a new part: `getUser` at U, `HTTPServer` at S. */
function partStarts(units: readonly Unit[]): number[] {
  const starts = [0];
  for (let i = 1; i < units.length; i++) {
    const before = units[i - 1]!.base;
    const here = units[i]!.base;
    const after = units[i + 1]?.base;
    if ((LOWER.test(before) && UPPER.test(here)) || (UPPER.test(before) && UPPER.test(here) && after !== undefined && LOWER.test(after))) starts.push(i);
  }
  return starts;
}

const wordOf = (units: readonly Unit[]): Word => ({ text: cut(units.map((u) => u.folded).join("").normalize("NFC")), start: units[0]!.start, end: units.at(-1)!.end });

/** The text's words and stretches without spaces, in order. */
export function pieces(text: string): Piece[] {
  const out: Piece[] = [];
  for (const run of runs(text)) {
    let from = 0;
    for (let i = 1; i <= run.length; i++) {
      if (i < run.length && run[i]!.spaceless === run[from]!.spaceless) continue;
      const units = run.slice(from, i);
      if (units[0]!.spaceless) {
        out.push({ kind: "spaceless", units: units.map((u) => ({ text: u.folded, start: u.start, end: u.end })) });
      } else {
        const starts = partStarts(units);
        const parts = starts.length < 2 ? [] : starts.map((s, n) => wordOf(units.slice(s, starts[n + 1] ?? units.length)));
        out.push({ kind: "word", word: wordOf(units), parts });
      }
      from = i;
    }
  }
  return out;
}

/** Every word the text is found by, each once: whole words, camel-case parts, and characters and pairs of characters. */
export function indexWords(text: string, into: Set<string> = new Set()): Set<string> {
  for (const piece of pieces(text)) {
    if (piece.kind === "word") {
      into.add(piece.word.text);
      for (const part of piece.parts) into.add(part.text);
      continue;
    }
    const { units } = piece;
    for (let i = 0; i < units.length; i++) {
      into.add(units[i]!.text);
      if (i + 1 < units.length) into.add(units[i]!.text + units[i + 1]!.text);
    }
  }
  return into;
}

/**
 * One word of a query. `prefix`: found by any word that begins with it. `phrase`: a stretch without spaces, found where
 * its characters stand together; `grams` are the words of the index it needs, its pairs (or itself, alone).
 */
export type Term = { readonly kind: "prefix"; readonly word: string } | { readonly kind: "phrase"; readonly units: readonly string[]; readonly grams: readonly string[] };

/** A query's terms, at most MAX_QUERY_WORDS, each once. Empty when what was typed has no letters or digits. */
export function parseQuery(text: string): Term[] {
  const terms: Term[] = [];
  const seen = new Set<string>();
  for (const piece of pieces(text.slice(0, MAX_QUERY_CHARS))) {
    let term: Term;
    if (piece.kind === "word") {
      term = { kind: "prefix", word: piece.word.text };
    } else {
      const units = piece.units.map((u) => u.text);
      const grams = units.length === 1 ? units : units.slice(1).map((u, i) => units[i]! + u);
      term = { kind: "phrase", units, grams: [...new Set(grams)] };
    }
    const key = term.kind === "prefix" ? `p:${term.word}` : `s:${term.units.join("\u0000")}`;
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length === MAX_QUERY_WORDS) break;
  }
  return terms;
}

/** A stretch of the text that matched, as `[start, end)` in UTF-16 units. */
export type Range = readonly [start: number, end: number];

/** Where each term matches in the text: every word a prefix term begins, and every place a phrase stands. */
function matchesOf(text: string, terms: readonly Term[]): Range[][] {
  const found: Range[][] = terms.map(() => []);
  for (const piece of pieces(text)) {
    terms.forEach((term, t) => {
      if (term.kind === "prefix") {
        if (piece.kind !== "word") return;
        if (piece.word.text.startsWith(term.word)) found[t]!.push([piece.word.start, piece.word.end]);
        else for (const part of piece.parts) if (part.text.startsWith(term.word)) found[t]!.push([part.start, part.end]);
        return;
      }
      if (piece.kind !== "spaceless") return;
      const { units } = piece;
      for (let i = 0; i + term.units.length <= units.length; i++) {
        if (term.units.every((u, n) => units[i + n]!.text === u)) found[t]!.push([units[i]!.start, units[i + term.units.length - 1]!.end]);
      }
    });
  }
  return found;
}

/** Joins ranges that overlap or touch, in order. */
function merged(ranges: readonly Range[]): Range[] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  for (const [s, e] of sorted) {
    const last = out.at(-1);
    if (last !== undefined && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

/** The stretches to mark for every term that matches in the text, merged and in order. */
export function marksIn(text: string, terms: readonly Term[]): Range[] {
  return merged(matchesOf(text, terms).flat());
}

/** How many of the terms match somewhere in the text. */
export function termsMatched(text: string, terms: readonly Term[]): number {
  return matchesOf(text, terms).filter((r) => r.length > 0).length;
}

/** Which of the terms match somewhere in the text. */
export function whichMatch(text: string, terms: readonly Term[]): boolean[] {
  return matchesOf(text, terms).map((r) => r.length > 0);
}

/** The stretches to mark when every term matches in the text; null when one doesn't. No terms match nothing. */
export function matchAll(text: string, terms: readonly Term[]): Range[] | null {
  if (terms.length === 0) return null;
  const found = matchesOf(text, terms);
  return found.every((r) => r.length > 0) ? merged(found.flat()) : null;
}
