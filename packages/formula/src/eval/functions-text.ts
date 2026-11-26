import { convertedSize, toNumber, toText, UNCHARGED, type ComplexCharge, type DateContext } from "./convert.ts";
import type { FuelSink } from "./fuel.ts";
import { snap } from "./number.ts";
import {
  codePointLength,
  codePoints,
  foldedLength,
  forEachFoldedPart,
  foldKey,
  fromCodePoints,
  isLetter,
  isLetterOrMark,
  LONGEST_DECOMPOSITION,
  lowerCodePoint,
  mapCodePoints,
  nfc,
  titleCodePoint,
  upperCodePoint,
} from "./unicode.ts";
import { WORK } from "./work.ts";
import { errorValue, isError, numberResult, type ErrorValue, type Value } from "./value.ts";

/** The text function family and `&` (design section 3). Arity is checked by the registry. */
export type TextContext = DateContext & FuelSink;
export type TextFunction = (args: readonly Value[], context: TextContext) => Value;

export const MAX_TEXT_CODE_POINTS = 32_767;

/** NFC output is at least the input over the longest decomposition, so more input than this can never fit the cap. */
const MAX_INPUT_CODE_POINTS = MAX_TEXT_CODE_POINTS * LONGEST_DECOMPOSITION;

const badText = () => errorValue("#VALUE!");

function isTextValue(value: Value): value is string {
  return typeof value === "string";
}

/** The leftmost Error operand, then the first Error item of the leftmost List holding one. */
function firstError(args: readonly Value[]): ErrorValue | null {
  for (const arg of args) if (isError(arg)) return arg;
  for (const arg of args) {
    if (typeof arg !== "object" || arg.t !== "list") continue;
    for (const item of arg.items) if (isError(item)) return item;
  }
  return null;
}

/** A text argument as NFC. A List's joined text is produced text, so it obeys the cap and is measured before it is built. */
function textArgument(value: Value, context: DateContext): string | ErrorValue {
  if (typeof value === "object" && value.t === "list") {
    const parts: string[] = [];
    let size = -2;
    for (const item of value.items) {
      const text = toText(item, context);
      if (typeof text !== "string") return text;
      size += codePointLength(text) + 2;
      if (size > MAX_INPUT_CODE_POINTS) return badText();
      parts.push(text);
    }
    const joined = nfc(parts.join(", "), context.chargeComplex);
    return codePointLength(joined) > MAX_TEXT_CODE_POINTS ? badText() : joined;
  }
  const text = toText(value, context);
  return typeof text === "string" ? nfc(text, context.chargeComplex) : text;
}

function wholeArgument(value: Value): number | ErrorValue {
  const n = toNumber(value);
  if (typeof n !== "number") return n;
  const whole = Math.trunc(snap(n));
  if (!Number.isSafeInteger(whole)) return errorValue("#NUM!");
  return whole === 0 ? 0 : whole;
}

type Kind = "text" | "whole";
type Parsed = (string | number)[];

/** Errors first, leftmost, then each argument's conversion in order. */
function parseArguments(args: readonly Value[], kinds: readonly Kind[], context: DateContext): Parsed | ErrorValue {
  const error = firstError(args);
  if (error !== null) return error;
  const parsed: Parsed = [];
  for (let i = 0; i < args.length; i++) {
    const converted = kinds[i] === "whole" ? wholeArgument(args[i]!) : textArgument(args[i]!, context);
    if (typeof converted === "object") return converted;
    parsed.push(converted);
  }
  return parsed;
}

function textFunction(kinds: readonly Kind[], compute: (parsed: Parsed, count: number, context: TextContext) => Value): TextFunction {
  return (args, context) => {
    const parsed = parseArguments(args, kinds, context);
    return Array.isArray(parsed) ? compute(parsed, args.length, context) : parsed;
  };
}

/** Produced text: NFC and within the cap. */
function produced(text: string, charge: ComplexCharge): Value {
  const normal = nfc(text, charge);
  return codePointLength(normal) > MAX_TEXT_CODE_POINTS ? badText() : normal;
}

/** Joins NFC parts, rejecting input that can't fit before building the text. */
function joinParts(parts: readonly string[], charge: ComplexCharge): Value {
  let sum = 0;
  for (const part of parts) sum += codePointLength(part);
  return sum > MAX_INPUT_CODE_POINTS ? badText() : produced(parts.join(""), charge);
}

/** The first index of needle at or after `from`, in time linear in both lengths. */
function indexOfPoints(haystack: readonly number[], needle: readonly number[], from: number): number {
  const failure = new Int32Array(needle.length);
  for (let i = 1, k = 0; i < needle.length; i++) {
    while (k > 0 && needle[i] !== needle[k]) k = failure[k - 1]!;
    if (needle[i] === needle[k]) k++;
    failure[i] = k;
  }
  for (let i = from, k = 0; i < haystack.length; i++) {
    while (k > 0 && haystack[i] !== needle[k]) k = failure[k - 1]!;
    if (haystack[i] === needle[k]) k++;
    if (k === needle.length) return i - k + 1;
  }
  return -1;
}

function find(needleText: string, text: string, start: number): Value {
  const points = codePoints(text);
  if (start < 1 || start > points.length + 1) return badText();
  if (needleText.length === 0) return start;
  const index = indexOfPoints(points, codePoints(needleText), start - 1);
  return index < 0 ? badText() : index + 1;
}

const SEARCH_CHUNK = 1024;

/** A non-empty SEARCH needle's folded key and the multiset of its folded parts, which don't depend on the text. */
type Needle = { key: string; parts: ReadonlyMap<number, number>; size: number };

function prepareNeedle(needleText: string, sink: FuelSink): Needle {
  const key = foldKey(needleText, sink.chargeComplex);
  const parts = new Map<number, number>();
  let size = 0;
  for (const cp of codePoints(key)) {
    forEachFoldedPart(cp, (part) => {
      size++;
      parts.set(part, (parts.get(part) ?? 0) + 1);
    });
  }
  return { key, parts, size };
}

function search(needleText: string, text: string, start: number, sink: FuelSink): Value {
  const points = codePoints(text);
  if (start < 1 || start > points.length + 1) return badText();
  if (needleText.length === 0) return start;
  return searchFor(prepareNeedle(needleText, sink), points, start, sink);
}

function searchFor(needle: Needle, points: readonly number[], start: number, sink: FuelSink): Value {
  const key = needle.key;
  // Equal keys have equal canonical decompositions, so a match has exactly the needle's multiset of code points.
  // A slice's decomposed length only grows with its end, so each start has one candidate end. `balance` is the slice's
  // count of each code point minus the needle's, and `unbalanced` counts the non-zero entries.
  const balance = new Map<number, number>();
  for (const [part, count] of needle.parts) balance.set(part, -count);
  let unbalanced = needle.parts.size;
  const adjust = (cp: number, delta: number) => {
    const before = balance.get(cp) ?? 0;
    const after = before + delta;
    if (before === 0) unbalanced++;
    if (after === 0) unbalanced--;
    balance.set(cp, after);
  };
  const enter = (part: number) => {
    size++;
    WORK.searchSteps++;
    adjust(part, 1);
  };
  const leave = (part: number) => {
    size--;
    adjust(part, -1);
  };
  const wantSize = needle.size;
  let size = 0;
  let end = start - 1;
  // The window's leading edge pays `searchStep` for each code point of the folded decompositions it enters, a chunk of
  // 1,024 characters at a time before it enters the chunk; an early match keeps the rest of its chunk. Counting a
  // chunk's parts reads a precomputed length per character, a linear pass the text fuel already paid for.
  let paid = start - 1;
  for (let i = start - 1; i < points.length; i++) {
    while (end < points.length && size < wantSize) {
      if (end === paid) {
        const chunkEnd = Math.min(paid + SEARCH_CHUNK, points.length);
        let parts = 0;
        for (let k = paid; k < chunkEnd; k++) parts += foldedLength(points[k]!);
        sink.charge("searchStep", parts);
        paid = chunkEnd;
      }
      forEachFoldedPart(points[end]!, enter);
      end++;
    }
    if (size === wantSize && unbalanced === 0) {
      sink.chargeSearch(wantSize);
      if (foldKey(fromCodePoints(points.slice(i, end)), sink.chargeComplex) === key) return i + 1;
    }
    forEachFoldedPart(points[i]!, leave);
  }
  return badText();
}

const NO_FUEL: FuelSink = { charge: () => {}, chargeText: () => {}, chargeSearch: () => {}, chargeComplex: UNCHARGED };

/**
 * Where SEARCH would find a needle, prepared once, in each text: from 1, or 0. View filters use it, outside any cell, so
 * nothing is charged; the needle's key and parts are built once rather than for every row.
 */
export function prepareFindFolded(needleText: string): (text: string) => number {
  const normal = nfc(needleText, UNCHARGED);
  const needle = normal.length === 0 ? null : prepareNeedle(normal, NO_FUEL);
  return (text) => {
    if (needle === null) return 1;
    const points = codePoints(nfc(text, UNCHARGED));
    const found = searchFor(needle, points, 1, NO_FUEL);
    return typeof found === "number" ? found : 0;
  };
}

/** Where SEARCH would find needle in text, from 1, or 0: the reference the prepared form is checked against. */
export function findFolded(needle: string, text: string): number {
  const found = search(nfc(needle, UNCHARGED), nfc(text, UNCHARGED), 1, NO_FUEL);
  return typeof found === "number" ? found : 0;
}

/**
 * REPT and SUBSTITUTE can return far more than they take, so each pays for its output's size before building it: the
 * cap is in code points, and the charge in UTF-16 units, like every text charge.
 */
function substitute(text: string, old: string, replacement: string, which: number | null, sink: FuelSink): Value {
  if (old.length === 0) return produced(text, sink.chargeComplex);
  const points = codePoints(text);
  const target = codePoints(old);
  const found: number[] = [];
  let occurrence = 0;
  for (let index = indexOfPoints(points, target, 0); index >= 0; index = indexOfPoints(points, target, index + target.length)) {
    occurrence++;
    if (which !== null && occurrence !== which) continue;
    found.push(index);
    if (which !== null) break;
  }
  if (found.length === 0) return produced(text, sink.chargeComplex);
  const size = points.length + found.length * (codePointLength(replacement) - target.length);
  if (size > MAX_INPUT_CODE_POINTS) return badText();
  sink.chargeText(text.length + found.length * (replacement.length - old.length));
  const parts: string[] = [];
  let position = 0;
  for (const index of found) {
    parts.push(fromCodePoints(points.slice(position, index)), replacement);
    position = index + target.length;
  }
  parts.push(fromCodePoints(points.slice(position)));
  return joinParts(parts, sink.chargeComplex);
}

function repeat(text: string, count: number, sink: FuelSink): Value {
  if (text.length === 0 || count === 0) return "";
  const size = count * codePointLength(text);
  if (size > MAX_INPUT_CODE_POINTS) return badText();
  sink.chargeText(count * text.length);
  return produced(text.repeat(count), sink.chargeComplex);
}

function trimSpaces(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text.charCodeAt(start) === 32) start++;
  while (end > start && text.charCodeAt(end - 1) === 32) end--;
  return text.slice(start, end).replace(/ +/g, " ");
}

const mapCase = (map: (cp: number) => number) => textFunction(["text"], ([text], _count, context) => produced(mapCodePoints(text as string, map), context.chargeComplex));

function properCase(text: string, charge: ComplexCharge): Value {
  let afterLetter = false;
  const mapped = mapCodePoints(text, (cp) => {
    const result = isLetter(cp) && !afterLetter ? titleCodePoint(cp) : lowerCodePoint(cp);
    afterLetter = isLetterOrMark(cp);
    return result;
  });
  return produced(mapped, charge);
}

const NUMBER_TEXT = /^[+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?%?$/;

function parseValue(raw: string): Value {
  let text = raw;
  while (text.startsWith(" ")) text = text.slice(1);
  while (text.endsWith(" ")) text = text.slice(0, -1);
  if (!NUMBER_TEXT.test(text)) return badText();
  const isPercent = text.endsWith("%");
  const body = isPercent ? text.slice(0, -1) : text;
  const x = Number(body);
  const mantissa = body.split(/[eE]/)[0]!;
  if (!Number.isFinite(x) || (x === 0 && /[1-9]/.test(mantissa))) return errorValue("#NUM!");
  return numberResult(isPercent ? x / 100 : x);
}

/** The `&` operator and CONCATENATE. */
export function concatenate(args: readonly Value[], context: DateContext): Value {
  const error = firstError(args);
  if (error !== null) return error;
  const parts: string[] = [];
  for (const arg of args) {
    const text = textArgument(arg, context);
    if (typeof text !== "string") return text;
    parts.push(text);
  }
  return joinParts(parts, context.chargeComplex);
}

const substituteArguments = textFunction(["text", "text", "text", "whole"], ([text, old, replacement, which], count, context) =>
  substitute(text as string, old as string, replacement as string, count < 4 ? null : (which as number), context),
);

export const TEXT_FUNCTIONS: ReadonlyMap<string, TextFunction> = new Map<string, TextFunction>([
  ["CONCATENATE", concatenate],
  ["EXACT", textFunction(["text", "text"], ([a, b]) => a === b)],
  ["FIND", textFunction(["text", "text", "whole"], ([needle, text, start], count) => find(needle as string, text as string, count < 3 ? 1 : (start as number)))],
  [
    "LEFT",
    textFunction(["text", "whole"], ([text, n], count, context) => {
      const size = count < 2 ? 1 : (n as number);
      return size < 0 ? badText() : produced(fromCodePoints(codePoints(text as string).slice(0, size)), context.chargeComplex);
    }),
  ],
  ["LEN", textFunction(["text"], ([text]) => codePointLength(text as string))],
  ["LOWER", mapCase(lowerCodePoint)],
  [
    "MID",
    textFunction(["text", "whole", "whole"], ([text, s, n], _count, context) => {
      const start = s as number;
      const size = n as number;
      if (start < 1 || size < 0) return badText();
      return produced(fromCodePoints(codePoints(text as string).slice(start - 1, start - 1 + size)), context.chargeComplex);
    }),
  ],
  ["PROPER", textFunction(["text"], ([text], _count, context) => properCase(text as string, context.chargeComplex))],
  [
    "REPLACE",
    textFunction(["text", "whole", "whole", "text"], ([text, s, n, replacement], _count, context) => {
      const start = s as number;
      const size = n as number;
      if (start < 1 || size < 0) return badText();
      const points = codePoints(text as string);
      return joinParts([fromCodePoints(points.slice(0, start - 1)), replacement as string, fromCodePoints(points.slice(start - 1 + size))], context.chargeComplex);
    }),
  ],
  [
    "REPT",
    (args, context) => {
      const error = firstError(args);
      if (error !== null) return error;
      const count = wholeArgument(args[1]!);
      if (typeof count !== "number") return count;
      if (count < 0) return badText();
      const text = textArgument(args[0]!, context);
      return typeof text === "string" ? repeat(text, count, context) : text;
    },
  ],
  [
    "RIGHT",
    textFunction(["text", "whole"], ([text, n], count, context) => {
      const size = count < 2 ? 1 : (n as number);
      if (size < 0) return badText();
      const points = codePoints(text as string);
      return produced(fromCodePoints(points.slice(Math.max(0, points.length - size))), context.chargeComplex);
    }),
  ],
  [
    "SEARCH",
    (args, context) => {
      const error = firstError(args);
      if (error !== null) return error;
      // Text arguments by UTF-16 length, an upper bound on code points; anything else by the most text it can become.
      // Both are measured without walking text, before converting anything.
      let size = 0;
      for (const arg of args.slice(0, 2)) size += convertedSize(arg);
      context.chargeText(size);
      const parsed = parseArguments(args, ["text", "text", "whole"], context);
      if (!Array.isArray(parsed)) return parsed;
      return search(parsed[0] as string, parsed[1] as string, args.length < 3 ? 1 : (parsed[2] as number), context);
    },
  ],
  [
    "SUBSTITUTE",
    (args, context) => {
      const error = firstError(args);
      if (error !== null) return error;
      if (args.length === 4) {
        const which = wholeArgument(args[3]!);
        if (typeof which !== "number") return which;
        if (which < 1) return badText();
      }
      return substituteArguments(args, context);
    },
  ],
  [
    "T",
    (args) => {
      const value = args[0]!;
      if (isError(value)) return value;
      return isTextValue(value) ? value : "";
    },
  ],
  ["TRIM", textFunction(["text"], ([text], _count, context) => produced(trimSpaces(text as string), context.chargeComplex))],
  ["UPPER", mapCase(upperCodePoint)],
  ["VALUE", textFunction(["text"], ([text]) => parseValue(text as string))],
]);
