import type { ComplexCharge } from "./convert.ts";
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

// Per-character lookups read flat tables for the BMP, where nearly all text lives, and the maps above it. A hash
// lookup per character set the price of all text (it was slowest for text of many different characters), and every
// client pays that price, so these are fixed-size arrays: the same answers, at the same speed for any character.
const BMP = 0x10000;
function mappingTable(map: Map<number, number>): Int32Array {
  const table = new Int32Array(BMP);
  for (let cp = 0; cp < BMP; cp++) table[cp] = map.get(cp) ?? cp;
  return table;
}
const FOLD_BMP = mappingTable(FOLD);
const UPPER_BMP = mappingTable(UPPER);
const LOWER_BMP = mappingTable(LOWER);
const TITLE_BMP = mappingTable(TITLE);
const LETTER_FLAG = 1;
const LETTER_OR_MARK_FLAG = 2;
const FLAGS_BMP = new Uint8Array(BMP);
const CCC_BMP = new Uint8Array(BMP);
for (let cp = 0; cp < BMP; cp++) {
  FLAGS_BMP[cp] = (LETTERS.has(cp) ? LETTER_FLAG : 0) | (LETTER_OR_MARK.has(cp) ? LETTER_OR_MARK_FLAG : 0);
  CCC_BMP[cp] = CCC.get(cp) ?? 0;
}

export const combiningClass = (cp: number) => (cp < BMP ? CCC_BMP[cp]! : (CCC.get(cp) ?? 0));
export const isLetterOrMark = (cp: number) => (cp < BMP ? (FLAGS_BMP[cp]! & LETTER_OR_MARK_FLAG) !== 0 : LETTER_OR_MARK.has(cp));
export const isLetter = (cp: number) => (cp < BMP ? (FLAGS_BMP[cp]! & LETTER_FLAG) !== 0 : LETTERS.has(cp));
export const foldCodePoint = (cp: number) => (cp < BMP ? FOLD_BMP[cp]! : (FOLD.get(cp) ?? cp));
export const upperCodePoint = (cp: number) => (cp < BMP ? UPPER_BMP[cp]! : (UPPER.get(cp) ?? cp));
export const lowerCodePoint = (cp: number) => (cp < BMP ? LOWER_BMP[cp]! : (LOWER.get(cp) ?? cp));
export const titleCodePoint = (cp: number) => (cp < BMP ? TITLE_BMP[cp]! : (TITLE.get(cp) ?? cp));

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

// Every BMP code point's folded decomposition, precomputed into one flat array, so SEARCH's window reads it without
// building an array per character.
const FOLDED_OFFSET = new Int32Array(BMP);
const FOLDED_LENGTH = new Uint8Array(BMP);
const foldedParts: number[] = [];
for (let cp = 0; cp < BMP; cp++) {
  const parts = foldedDecomposition(cp);
  FOLDED_OFFSET[cp] = foldedParts.length;
  FOLDED_LENGTH[cp] = parts.length;
  for (const part of parts) foldedParts.push(part);
}
const FOLDED_PARTS = Int32Array.from(foldedParts);

/** How many code points `cp`'s folded decomposition has. */
export const foldedLength = (cp: number) => (cp < BMP ? FOLDED_LENGTH[cp]! : foldedDecomposition(cp).length);

/** Calls `visit` with each code point of `cp`'s folded decomposition, in order. */
export function forEachFoldedPart(cp: number, visit: (part: number) => void): void {
  if (cp >= BMP) {
    for (const part of foldedDecomposition(cp)) visit(part);
    return;
  }
  const end = FOLDED_OFFSET[cp]! + FOLDED_LENGTH[cp]!;
  for (let i = FOLDED_OFFSET[cp]!; i < end; i++) visit(FOLDED_PARTS[i]!);
}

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

let mapBuffer = new Uint16Array(4096);
// ignoreBOM: a leading U+FEFF is text like any other, not a byte-order mark to drop. Typed arrays use the platform's
// byte order, which is little-endian on every engine we run on.
const UTF16 = new TextDecoder("utf-16le", { ignoreBOM: true });

/**
 * Text with each code point replaced by `map(cp)`, in one pass into a reused buffer: no array per call. A lone
 * surrogate is U+FFFD, as in `codePoints`.
 */
export function mapCodePoints(text: string, map: (cp: number) => number): string {
  WORK.textCodePoints += text.length;
  if (mapBuffer.length < 2 * text.length) mapBuffer = new Uint16Array(2 * text.length);
  const out = mapBuffer;
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdfff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (cp <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
        cp = (cp - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
        i++;
      } else cp = 0xfffd;
    }
    const mapped = map(cp);
    if (mapped < 0x10000) out[n++] = mapped;
    else {
      out[n++] = 0xd800 + ((mapped - 0x10000) >> 10);
      out[n++] = 0xdc00 + ((mapped - 0x10000) & 0x3ff);
    }
  }
  return UTF16.decode(out.subarray(0, n));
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

/**
 * Runs of marks longer than this sort by counting; shorter ones by insertion. At 16 the worst case of either is a few
 * steps per mark: insertion makes at most 7.5 comparisons per mark, and counting clears and sums one slot per class.
 */
const SHORT_RUN = 16;
// The combining classes that occur, numbered densely, so counting touches about 55 slots, not 256.
const DENSE_CLASS = new Uint8Array(256);
const CLASS_OF_DENSE: number[] = [];
for (const cc of [...new Set(CCC.values())].sort((x, y) => x - y)) {
  DENSE_CLASS[cc] = CLASS_OF_DENSE.length;
  CLASS_OF_DENSE.push(cc);
}
const runCounts = new Int32Array(CLASS_OF_DENSE.length);

/**
 * Stable sort of each run of non-starters by combining class, in time linear in the run for any order: a stored text
 * can be one run of marks as long as a cell's fuel buys, and a comparison sort's cost would depend on the order.
 */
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
    if (!ordered) sortRun(points, i, end);
    i = end;
  }
}

function sortRun(points: number[], start: number, end: number): void {
  if (end - start <= SHORT_RUN) {
    for (let k = start + 1; k < end; k++) {
      const cp = points[k]!;
      const cc = combiningClass(cp);
      let j = k - 1;
      while (j >= start && combiningClass(points[j]!) > cc) {
        points[j + 1] = points[j]!;
        j--;
      }
      points[j + 1] = cp;
    }
    return;
  }
  runCounts.fill(0);
  for (let k = start; k < end; k++) runCounts[DENSE_CLASS[combiningClass(points[k]!)]!]!++;
  for (let i = 0, offset = start; i < runCounts.length; i++) {
    const count = runCounts[i]!;
    runCounts[i] = offset;
    offset += count;
  }
  const run = points.slice(start, end);
  for (const cp of run) points[runCounts[DENSE_CLASS[combiningClass(cp)]!]!++] = cp;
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

/**
 * NFC quick check (UAX #15), derived from the pinned tables: No for singletons, excluded composites and decompositions
 * that start with a non-starter; Maybe for anything that can combine with what precedes it (the second element of a
 * primary composite, Hangul V and T jamo, and composites whose full decomposition starts with one of those).
 */
const NOT_STABLE = new Set<number>();
for (const [cp, parts] of DECOMPOSITION) {
  if (parts.length === 1 || EXCLUDED.has(cp) || combiningClass(parts[0]!) !== 0) NOT_STABLE.add(cp);
  else if (parts.length === 2) NOT_STABLE.add(parts[1]!);
}
for (let cp = V_BASE; cp < V_BASE + V_COUNT; cp++) NOT_STABLE.add(cp);
for (let cp = T_BASE + 1; cp < T_BASE + T_COUNT; cp++) NOT_STABLE.add(cp);
// A composite whose full decomposition starts with a Maybe can combine with what precedes it once decomposed
// (U+16D68 after U+16D63 composes to U+16D6A), so it is Maybe too.
for (const cp of DECOMPOSITION.keys()) {
  const parts: number[] = [];
  decomposeInto(cp, parts);
  if (NOT_STABLE.has(parts[0]!)) NOT_STABLE.add(cp);
}

/**
 * A Maybe with no decomposition of its own can be decided from the code point before it, which is all composition can
 * join it to once the text before it is NFC:
 * - with combining class 0, nothing can stand between them (a starter would be the last starter; a mark blocks it);
 * - with a nonzero class, when the code point before it is a starter with no decomposition, that starter is the last
 *   one, nothing stands between them, and nothing reorders.
 * Either way it passes when the two don't compose. Everything else not stable fails.
 */
const RESOLVABLE: number[] = [...NOT_STABLE].filter((cp) => !DECOMPOSITION.has(cp) && !(cp >= S_BASE && cp < S_BASE + S_COUNT)).sort((x, y) => x - y);
const maybeIndex = new Map(RESOLVABLE.map((cp, i) => [cp, i]));
/** The first elements that compose, outside Hangul, with a resolvable Maybe. */
const firstElements: number[] = [];
const firstIndex = new Map<number, number>();
for (const [key] of COMPOSITION) {
  const first = Math.floor(key / PAIR);
  if (maybeIndex.has(key % PAIR) && !firstIndex.has(first)) {
    firstIndex.set(first, firstElements.length);
    firstElements.push(first);
  }
}
// Whether first element f composes with resolvable Maybe m: one byte at f × RESOLVABLE.length + m, so passing text
// never takes a hash lookup in the BMP, however its first elements and Maybes alternate.
const COMPOSES = new Uint8Array(firstElements.length * RESOLVABLE.length);
for (const [key] of COMPOSITION) {
  const m = maybeIndex.get(key % PAIR);
  if (m !== undefined) COMPOSES[firstIndex.get(Math.floor(key / PAIR))! * RESOLVABLE.length + m] = 1;
}
const FIRST_BMP = new Int16Array(BMP).fill(-1);
for (const [cp, i] of firstIndex) if (cp < BMP) FIRST_BMP[cp] = i;
const MAYBE_BMP = new Int16Array(BMP).fill(-1);
for (const [cp, i] of maybeIndex) if (cp < BMP) MAYBE_BMP[cp] = i;
/** Starters with no decomposition (not Hangul syllables), in the BMP. */
const PLAIN_STARTER_BMP = new Uint8Array(BMP);
for (let cp = 0; cp < BMP; cp++) PLAIN_STARTER_BMP[cp] = combiningClass(cp) === 0 && !DECOMPOSITION.has(cp) && !(cp >= S_BASE && cp < S_BASE + S_COUNT) ? 1 : 0;

const isPlainStarter = (cp: number) => (cp < BMP ? PLAIN_STARTER_BMP[cp] === 1 : combiningClass(cp) === 0 && !DECOMPOSITION.has(cp));

/** Whether a resolvable Maybe stays as it is after `previous` (-1 at the start of the text), which passed. */
function resolves(previous: number, cp: number, cc: number): boolean {
  if (cc !== 0 && (previous < 0 || !isPlainStarter(previous))) return false;
  if (previous < 0) return true;
  if (isHangulV(cp)) return !(previous >= L_BASE && previous < L_BASE + L_COUNT);
  if (isHangulT(cp)) return !(previous >= S_BASE && previous < S_BASE + S_COUNT && (previous - S_BASE) % T_COUNT === 0);
  const f = previous < BMP ? FIRST_BMP[previous]! : (firstIndex.get(previous) ?? -1);
  if (f < 0) return true;
  const m = cp < BMP ? MAYBE_BMP[cp]! : maybeIndex.get(cp)!;
  return COMPOSES[f * RESOLVABLE.length + m] === 0;
}

// Per code point, for the BMP and planes 1 and 2 (emoji, historic scripts, CJK extensions), where nearly all text
// lives: the combining class of a stable code point; MAYBE for a resolvable Maybe; UNSTABLE for anything else not
// stable, and for surrogates. Above them, the sets.
const UNSTABLE = 255;
const MAYBE = 254;
const TABLED = 0x30000;
const CLASS_TABLE = new Uint8Array(TABLED);
const classOf = (cp: number) => ((cp >= 0xd800 && cp <= 0xdfff) || (NOT_STABLE.has(cp) && !maybeIndex.has(cp)) ? UNSTABLE : maybeIndex.has(cp) ? MAYBE : combiningClass(cp));
for (let cp = 0; cp < TABLED; cp++) CLASS_TABLE[cp] = classOf(cp);
// Code points nothing can compose with as a first element: not in the composition table, not a leading jamo, not an
// LV syllable. After one of these a class-0 Maybe passes with one array read.
const CANNOT_START = new Uint8Array(BMP);
for (let cp = 0; cp < BMP; cp++) {
  const hangulFirst = (cp >= L_BASE && cp < L_BASE + L_COUNT) || (cp >= S_BASE && cp < S_BASE + S_COUNT && (cp - S_BASE) % T_COUNT === 0);
  CANNOT_START[cp] = FIRST_BMP[cp]! < 0 && !hangulFirst ? 1 : 0;
}

/** Whether text passes the NFC quick check: then NFC leaves it unchanged. */
export function passesQuickCheck(text: string): boolean {
  let last = 0;
  let previous = -1;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x300) {
      last = 0;
      previous = unit;
      continue;
    }
    let cp = unit;
    let cc = CLASS_TABLE[unit]!;
    if (cc >= MAYBE) {
      if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next < 0xdc00 || next > 0xdfff) return false;
        cp = (unit - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
        i++;
        cc = cp < TABLED ? CLASS_TABLE[cp]! : classOf(cp);
      }
      if (cc === UNSTABLE) return false;
      if (cc === MAYBE) {
        cc = cp < BMP ? CCC_BMP[cp]! : combiningClass(cp);
        // The common case, a vowel sign or nukta after an ordinary consonant, takes array reads only.
        if (previous >= 0 && previous < BMP && cp < BMP && (cc === 0 || PLAIN_STARTER_BMP[previous] === 1)) {
          // Outside Hangul, one byte of the composition table decides it.
          if (CANNOT_START[previous] === 0) {
            const f = FIRST_BMP[previous]!;
            if (f < 0 || isHangulV(cp) || isHangulT(cp)) {
              if (!resolves(previous, cp, cc)) return false;
            } else if (COMPOSES[f * RESOLVABLE.length + MAYBE_BMP[cp]!] === 1) return false;
          }
        } else if (!resolves(previous, cp, cc)) return false;
      }
    }
    if (cc !== 0 && cc < last) return false;
    last = cc;
    previous = cp;
  }
  return true;
}

/** NFC by the full algorithm, never the quick check: the reference the quick check is tested against. */
export function nfcFull(text: string): string {
  return fromCodePoints(nfcPoints(codePoints(text)));
}

const DECOMPOSED_BMP = new Uint8Array(BMP);
for (let cp = 0; cp < BMP; cp++) {
  const parts: number[] = [];
  decomposeInto(cp, parts);
  DECOMPOSED_BMP[cp] = parts.length;
}

/** How many code points text's full canonical decomposition has, counting each lone surrogate as one. */
export function decomposedLength(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        const cp = (unit - 0xd800) * 0x400 + (next - 0xdc00) + 0x10000;
        if (DECOMPOSITION.has(cp)) {
          const parts: number[] = [];
          decomposeInto(cp, parts);
          count += parts.length;
        } else count++;
        i++;
        continue;
      }
    }
    count += DECOMPOSED_BMP[unit]!;
  }
  return count;
}

/**
 * NFC of well-formed text. Text that passes the quick check is returned as it is. Text that fails pays, before the
 * slow path, `complexTextPer16` per started block of 16 of the larger of its UTF-16 units and its decomposed code
 * points: first for its units, then, after counting its decomposition, for the blocks beyond those.
 */
/** `textBlocks` from fuel.ts, kept here so this file stands alone (the mutation harnesses load it without the meter). */
export const complexBlocks = (count: number) => Math.max(1, Math.ceil(count / 16));

export function nfc(text: string, charge: ComplexCharge): string {
  WORK.textCodePoints += text.length;
  if (passesQuickCheck(text)) return text;
  const paid = complexBlocks(text.length);
  charge(paid);
  const extra = complexBlocks(Math.max(text.length, decomposedLength(text))) - paid;
  if (extra > 0) charge(extra);
  const decomposed: number[] = [];
  for (const cp of codePoints(text)) decomposeInto(cp, decomposed);
  WORK.complexUnits += Math.max(text.length, decomposed.length);
  reorder(decomposed);
  return fromCodePoints(compose(decomposed));
}

/** The equality key: NFC, simple case fold, NFC. Each normalization of text that fails the quick check pays. */
export function foldKey(text: string, charge: ComplexCharge): string {
  WORK.textCodePoints += text.length;
  return nfc(mapCodePoints(nfc(text, charge), foldCodePoint), charge);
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
