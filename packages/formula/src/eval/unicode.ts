import { WORK } from "./work.ts";
import UNICODE_TABLE from "./unicode-v1.json" with { type: "json" };

/**
 * Pinned Unicode 18.0.0 behavior (design section 3, decision 0010). The evaluator never calls `normalize`,
 * `toLowerCase`, `toUpperCase`, `localeCompare` or `Intl`, because those follow each engine's Unicode version.
 */

export const UNICODE_VERSION = UNICODE_TABLE.version;

function readMapping(flat: readonly number[]): Map<number, number> {
  const map = new Map<number, number>();
  let cp = 0;
  for (let i = 0; i < flat.length; i += 2) {
    cp += flat[i]!;
    map.set(cp, cp + flat[i + 1]!);
  }
  return map;
}

function readRanges(flat: readonly number[]): Set<number> {
  const set = new Set<number>();
  let cp = 0;
  for (let i = 0; i < flat.length; i += 2) {
    cp += flat[i]!;
    for (let k = 0; k < flat[i + 1]!; k++) set.add(cp + k);
    cp += flat[i + 1]!;
  }
  return set;
}

const FOLD = readMapping(UNICODE_TABLE.fold);
const UPPER = readMapping(UNICODE_TABLE.upper);
const LOWER = readMapping(UNICODE_TABLE.lower);
const TITLE = readMapping(UNICODE_TABLE.title);
const LETTER_OR_MARK = readRanges(UNICODE_TABLE.letterOrMark);
const LETTERS = readRanges(UNICODE_TABLE.letters);
const EXCLUDED = readRanges(UNICODE_TABLE.excluded);

const CCC = new Map<number, number>();
for (let i = 0, cp = 0; i < UNICODE_TABLE.ccc.length; i += 2) {
  cp += UNICODE_TABLE.ccc[i]!;
  CCC.set(cp, UNICODE_TABLE.ccc[i + 1]!);
}

const DECOMPOSITION = new Map<number, readonly number[]>();
const COMPOSITION = new Map<number, number>();
const PAIR = 0x200000;
for (let i = 0, cp = 0; i < UNICODE_TABLE.decomposition.length; ) {
  cp += UNICODE_TABLE.decomposition[i]!;
  const count = UNICODE_TABLE.decomposition[i + 1]!;
  const parts = UNICODE_TABLE.decomposition.slice(i + 2, i + 2 + count);
  DECOMPOSITION.set(cp, parts);
  if (count === 2 && !EXCLUDED.has(cp)) {
    COMPOSITION.set(parts[0]! * PAIR + parts[1]!, cp);
  }
  i += 2 + count;
}

const S_BASE = 0xac00;
const L_BASE = 0x1100;
const V_BASE = 0x1161;
const T_BASE = 0x11a7;
const L_COUNT = 19;
const V_COUNT = 21;
const T_COUNT = 28;
const N_COUNT = V_COUNT * T_COUNT;
const S_COUNT = L_COUNT * N_COUNT;

const isHangulV = (cp: number) => cp >= V_BASE && cp < V_BASE + V_COUNT;
const isHangulT = (cp: number) => cp > T_BASE && cp < T_BASE + T_COUNT;

export const combiningClass = (cp: number) => CCC.get(cp) ?? 0;
export const isLetterOrMark = (cp: number) => LETTER_OR_MARK.has(cp);
export const isLetter = (cp: number) => LETTERS.has(cp);
export const foldCodePoint = (cp: number) => FOLD.get(cp) ?? cp;
export const upperCodePoint = (cp: number) => UPPER.get(cp) ?? cp;
export const lowerCodePoint = (cp: number) => LOWER.get(cp) ?? cp;
export const titleCodePoint = (cp: number) => TITLE.get(cp) ?? cp;

/** The canonical decomposition of a code point's simple case fold. */
export function foldedDecomposition(cp: number): number[] {
  const out: number[] = [];
  decomposeInto(foldCodePoint(cp), out);
  return out;
}

let longest = 3; // A Hangul syllable decomposes to three code points.
for (const cp of DECOMPOSITION.keys()) {
  const parts: number[] = [];
  decomposeInto(cp, parts);
  if (parts.length > longest) longest = parts.length;
}

/** The most code points any single code point decomposes to. */
export const LONGEST_DECOMPOSITION = longest;

/** Code points of well-formed text, with each lone surrogate replaced by U+FFFD. */
export function codePoints(text: string): number[] {
  WORK.textCodePoints += text.length;
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out.push((unit - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000);
        i++;
        continue;
      }
    }
    out.push(unit >= 0xd800 && unit <= 0xdfff ? 0xfffd : unit);
  }
  return out;
}

export function fromCodePoints(points: readonly number[]): string {
  let out = "";
  for (let i = 0; i < points.length; i += 4096) out += String.fromCodePoint(...points.slice(i, i + 4096));
  return out;
}

function decomposeInto(cp: number, out: number[]): void {
  if (cp >= S_BASE && cp < S_BASE + S_COUNT) {
    const index = cp - S_BASE;
    out.push(L_BASE + Math.floor(index / N_COUNT), V_BASE + Math.floor((index % N_COUNT) / T_COUNT));
    if (index % T_COUNT !== 0) out.push(T_BASE + (index % T_COUNT));
    return;
  }
  const parts = DECOMPOSITION.get(cp);
  if (parts === undefined) {
    out.push(cp);
    return;
  }
  for (const part of parts) decomposeInto(part, out);
}

/** Stable sort of each run of non-starters by combining class, in n log n even for very long runs. */
function reorder(points: number[]): void {
  for (let i = 0; i < points.length; ) {
    if (combiningClass(points[i]!) === 0) {
      i++;
      continue;
    }
    let end = i + 1;
    let ordered = true;
    while (end < points.length && combiningClass(points[end]!) !== 0) {
      if (combiningClass(points[end]!) < combiningClass(points[end - 1]!)) ordered = false;
      end++;
    }
    if (!ordered) {
      const run = points.slice(i, end).sort((a, b) => combiningClass(a) - combiningClass(b));
      for (let k = 0; k < run.length; k++) points[i + k] = run[k]!;
    }
    i = end;
  }
}

function composePair(a: number, b: number): number | null {
  if (a >= L_BASE && a < L_BASE + L_COUNT && isHangulV(b)) return S_BASE + ((a - L_BASE) * V_COUNT + (b - V_BASE)) * T_COUNT;
  if (a >= S_BASE && a < S_BASE + S_COUNT && (a - S_BASE) % T_COUNT === 0 && isHangulT(b)) return a + (b - T_BASE);
  return COMPOSITION.get(a * PAIR + b) ?? null;
}

function compose(points: readonly number[]): number[] {
  const out: number[] = [];
  let starter = -1;
  let lastClass = 0;
  for (const cp of points) {
    const cc = combiningClass(cp);
    if (starter >= 0) {
      const blocked = out.length - 1 > starter && (lastClass === 0 || lastClass >= cc);
      if (!blocked) {
        const composite = composePair(out[starter]!, cp);
        if (composite !== null) {
          out[starter] = composite;
          continue;
        }
      }
    }
    if (cc === 0) {
      starter = out.length;
      lastClass = 0;
    } else {
      lastClass = cc;
    }
    out.push(cp);
  }
  return out;
}

function nfcPoints(points: readonly number[]): number[] {
  const decomposed: number[] = [];
  for (const cp of points) decomposeInto(cp, decomposed);
  reorder(decomposed);
  return compose(decomposed);
}

function isPlainLatin(text: string): boolean {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) >= 0x300) return false;
  return true;
}

/** NFC of well-formed text. Everything below U+0300 is already NFC, so ordinary text takes no table lookups. */
export function nfc(text: string): string {
  WORK.textCodePoints += text.length;
  if (isPlainLatin(text)) return text;
  return fromCodePoints(nfcPoints(codePoints(text)));
}

/** The equality key: NFC, simple case fold, NFC. */
export function foldKey(text: string): string {
  WORK.textCodePoints += text.length;
  return nfc(fromCodePoints(codePoints(nfc(text)).map(foldCodePoint)));
}

export const codePointLength = (text: string) => {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
};
