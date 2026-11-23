import { isForbiddenNameChar } from "@workspace/schema";
import { LIMITS } from "./limits.ts";
import { ERROR_CODES, type Diagnostic, type ErrorCode, type Fix, type Span } from "./tree.ts";

/**
 * A total, linear scanner (design section 3). Every input produces tokens in one pass, scanning never restarts
 * earlier in the input, and no regular expression runs on untrusted text.
 */

export type OpText = "+" | "-" | "*" | "/" | "^" | "%" | "&" | "=" | "<>" | "<" | "<=" | ">" | ">=" | "(" | ")" | ";" | ",";

export type Token =
  | { kind: "number"; value: number; raw: string; start: number; end: number }
  | { kind: "string"; value: string; start: number; end: number }
  | { kind: "name"; text: string; start: number; end: number }
  | { kind: "error"; code: ErrorCode; start: number; end: number }
  | { kind: "ref"; by: "id" | "name"; key: string; start: number; end: number }
  | { kind: "op"; text: OpText; start: number; end: number }
  /** Already reported. */
  | { kind: "bad"; start: number; end: number };

export type Scan = { tokens: Token[]; errors: Diagnostic[]; steps: number };

const CODE = {
  tab: 9, lf: 10, cr: 13, space: 32, quote: 34, hash: 35, percent: 37, amp: 38, apostrophe: 39, lparen: 40, rparen: 41,
  star: 42, plus: 43, comma: 44, minus: 45, dot: 46, slash: 47, zero: 48, nine: 57, colon: 58, semicolon: 59, lt: 60,
  eq: 61, gt: 62, bang: 33, dollar: 36, upperA: 65, upperE: 69, upperZ: 90, lbracket: 91, rbracket: 93, caret: 94,
  underscore: 95, lowerA: 97, lowerE: 101, lowerZ: 122, lbrace: 123, pipe: 124, rbrace: 125, tilde: 126, nel: 0x85,
  nbsp: 0xa0, lineSeparator: 0x2028, paragraphSeparator: 0x2029,
} as const;

const TYPOGRAPHIC: ReadonlySet<number> = new Set([CODE.nbsp, 0x2018, 0x2019, 0x201c, 0x201d, 0x2007, 0x202f, 0x3000]);
const RESERVED: ReadonlySet<number> = new Set([CODE.colon, CODE.bang, CODE.tilde, CODE.dollar, CODE.apostrophe, CODE.lbrace, CODE.rbrace, CODE.pipe]);
const SINGLE: ReadonlyMap<number, OpText> = new Map<number, OpText>([
  [CODE.plus, "+"], [CODE.minus, "-"], [CODE.star, "*"], [CODE.slash, "/"], [CODE.caret, "^"], [CODE.percent, "%"],
  [CODE.amp, "&"], [CODE.lparen, "("], [CODE.rparen, ")"], [CODE.semicolon, ";"], [CODE.comma, ","],
]);

const isDigit = (c: number) => c >= CODE.zero && c <= CODE.nine;
const isLetter = (c: number) => (c >= CODE.upperA && c <= CODE.upperZ) || (c >= CODE.lowerA && c <= CODE.lowerZ);
const isNameChar = (c: number) => isLetter(c) || isDigit(c) || c === CODE.underscore;
const isIdChar = (c: number) => isNameChar(c) || c === CODE.minus;
const isSpace = (c: number) => c === CODE.space || c === CODE.tab || c === CODE.lf || c === CODE.cr;
const isLineBreak = (c: number) => c === CODE.lf || c === CODE.cr || c === CODE.nel || c === CODE.lineSeparator || c === CODE.paragraphSeparator;

/** `#p_` and 22 to 61 id characters, without the leading "#" check being repeated by callers. */
export function isIdBody(body: string): boolean {
  if (body.length < 25 || body.length > 64) return false;
  if (body.charCodeAt(0) !== CODE.hash || body.charCodeAt(1) !== 112 || body.charCodeAt(2) !== CODE.underscore) return false;
  for (let i = 3; i < body.length; i++) if (!isIdChar(body.charCodeAt(i))) return false;
  return true;
}

export const isPropertyIdShape = (id: string): boolean => isIdBody(`#${id}`);

/** Decode a name body: a leading "##" is one "#", "]]" is "]", and "[[" is "[". */
function decodeName(body: string): string {
  const rest = body.startsWith("##") ? body.slice(1) : body;
  return rest.replaceAll("]]", "]").replaceAll("[[", "[");
}

/** The body of a name reference, escaped; the inverse of `decodeName`. */
export function encodeName(name: string): string {
  const escaped = name.replaceAll("]", "]]").replaceAll("[", "[[");
  return escaped.startsWith("#") ? `#${escaped}` : escaped;
}

/** Whether a name can be written as a reference under `NameBody`. */
export function isWritableName(name: string): boolean {
  if (name.length === 0 || !name.isWellFormed() || encodeName(name).length + 2 > LIMITS.referenceUnits) return false;
  for (const char of name) if (isForbiddenNameChar(char.codePointAt(0)!)) return false;
  return true;
}

const ERROR_LITERALS: readonly string[] = [...ERROR_CODES, "#NULL!"];

/** ASCII only: `toUpperCase` would turn a dotless i into "I". */
function asciiUpper(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    out += String.fromCharCode(c >= CODE.lowerA && c <= CODE.lowerZ ? c - 32 : c);
  }
  return out;
}

/** Scan `text`. Spans are shifted by `base`, so several runs can share one coordinate space. */
export function scan(text: string, base = 0): Scan {
  const tokens: Token[] = [];
  const errors: Diagnostic[] = [];
  const n = text.length;
  let i = 0;
  let steps = 0;
  const span = (start: number, end: number): Span => ({ start: start + base, end: end + base });
  const report = (code: Diagnostic["code"], start: number, end: number, extra: { params?: Record<string, string | number>; fixes?: Fix[] } = {}) => {
    if (errors.length < LIMITS.diagnostics) errors.push({ code, span: span(start, end), ...extra });
  };
  const bad = (start: number, end: number) => tokens.push({ kind: "bad", ...span(start, end) });

  const scanNumber = () => {
    const start = i;
    let malformed = false;
    while (i < n && isDigit(text.charCodeAt(i))) i++;
    if (text.charCodeAt(i) === CODE.dot) {
      i++;
      if (isDigit(text.charCodeAt(i))) while (i < n && isDigit(text.charCodeAt(i))) i++;
      else {
        const next = text.charCodeAt(i);
        const fixable = next !== CODE.upperE && next !== CODE.lowerE;
        report("number-trailing-dot", start, i, fixable ? { fixes: [{ edits: [{ span: span(start, i), text: text.slice(start, i - 1) }] }] } : {});
        malformed = true;
      }
    }
    const e = text.charCodeAt(i);
    if (e === CODE.upperE || e === CODE.lowerE) {
      i++;
      const sign = text.charCodeAt(i);
      if (sign === CODE.plus || sign === CODE.minus) i++;
      if (isDigit(text.charCodeAt(i))) while (i < n && isDigit(text.charCodeAt(i))) i++;
      else {
        if (!malformed) report("number-bad-exponent", start, i);
        malformed = true;
      }
    }
    steps += i - start;
    if (malformed) return bad(start, i);
    const raw = text.slice(start, i);
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      report("number-overflow", start, i);
      return bad(start, i);
    }
    if (value === 0 && hasNonZeroMantissa(raw)) {
      report("number-underflow", start, i);
      return bad(start, i);
    }
    tokens.push({ kind: "number", value, raw, ...span(start, i) });
  };

  const scanString = () => {
    const start = i;
    const parts: string[] = [];
    let at = i + 1;
    for (;;) {
      const q = text.indexOf('"', at);
      if (q === -1) {
        i = n;
        steps += n - start;
        report("unterminated-string", start, n, { fixes: [{ edits: [{ span: span(n, n), text: '"' }] }] });
        return bad(start, n);
      }
      parts.push(text.slice(at, q));
      if (text.charCodeAt(q + 1) === CODE.quote) {
        parts.push('"');
        at = q + 2;
      } else {
        i = q + 1;
        break;
      }
    }
    steps += i - start;
    const value = parts.join("");
    if (value.includes("\0")) {
      report("nul-in-string", start, i);
      return bad(start, i);
    }
    tokens.push({ kind: "string", value, ...span(start, i) });
  };

  const scanName = () => {
    const start = i;
    while (i < n && isNameChar(text.charCodeAt(i))) i++;
    while (text.charCodeAt(i) === CODE.dot && isNameChar(text.charCodeAt(i + 1))) {
      i++;
      while (i < n && isNameChar(text.charCodeAt(i))) i++;
    }
    steps += i - start;
    tokens.push({ kind: "name", text: text.slice(start, i), ...span(start, i) });
  };

  const scanError = () => {
    const start = i;
    for (const literal of ERROR_LITERALS) {
      const found = text.slice(i, i + literal.length);
      if (asciiUpper(found) !== literal) continue;
      i += literal.length;
      steps += literal.length;
      if (literal === "#NULL!") {
        report("unsupported-error-literal", start, i);
        return bad(start, i);
      }
      if (found !== literal) {
        report("error-literal-case", start, i, { fixes: [{ edits: [{ span: span(start, i), text: literal }] }] });
        return bad(start, i);
      }
      tokens.push({ kind: "error", code: literal as ErrorCode, ...span(start, i) });
      return;
    }
    i++;
    steps++;
    report("unexpected-character", start, i, { params: { codePoint: CODE.hash } });
    bad(start, i);
  };

  const scanReference = () => {
    const start = i;
    i++;
    let closed = false;
    while (i < n) {
      steps++;
      const c = text.charCodeAt(i);
      if (c === CODE.rbracket) {
        if (text.charCodeAt(i + 1) === CODE.rbracket) {
          i += 2;
          continue;
        }
        closed = true;
        break;
      }
      if (c === CODE.lbracket) {
        if (text.charCodeAt(i + 1) === CODE.lbracket) {
          i += 2;
          continue;
        }
        break;
      }
      if (isLineBreak(c)) break;
      i++;
    }
    const body = text.slice(start + 1, i);
    if (!closed) {
      report("unterminated-reference", start, i);
      return bad(start, i);
    }
    i++;
    if (i - start > LIMITS.referenceUnits) {
      report("reference-too-long", start, i);
      return bad(start, i);
    }
    if (body === "") {
      report("empty-reference", start, i);
      return bad(start, i);
    }
    if (isIdBody(body)) {
      tokens.push({ kind: "ref", by: "id", key: body.slice(1), ...span(start, i) });
      return;
    }
    for (const char of body) {
      steps++;
      if (isForbiddenNameChar(char.codePointAt(0)!)) {
        report("bad-reference-character", start, i, { params: { codePoint: char.codePointAt(0)! } });
        return bad(start, i);
      }
    }
    if (body.charCodeAt(0) === CODE.hash && body.charCodeAt(1) !== CODE.hash) {
      const fits = i - start + 1 <= LIMITS.referenceUnits;
      report("bad-id-reference", start, i, fits ? { fixes: [{ edits: [{ span: span(start, i), text: `[#${body}]` }] }] } : {});
      return bad(start, i);
    }
    tokens.push({ kind: "ref", by: "name", key: decodeName(body), ...span(start, i) });
  };

  while (i < n) {
    steps++;
    const c = text.charCodeAt(i);
    if (isSpace(c)) {
      i++;
      continue;
    }
    if (isDigit(c) || (c === CODE.dot && isDigit(text.charCodeAt(i + 1)))) scanNumber();
    else if (isLetter(c)) scanName();
    else if (c === CODE.quote) scanString();
    else if (c === CODE.lbracket) scanReference();
    else if (c === CODE.hash) scanError();
    else if (c === CODE.eq) {
      const next = text.charCodeAt(i + 1);
      if (next === CODE.eq || next === CODE.gt) {
        report(next === CODE.eq ? "double-equals" : "wrong-arrow", i, i + 2, { fixes: [{ edits: [{ span: span(i, i + 2), text: next === CODE.eq ? "=" : ">=" }] }] });
        bad(i, i + 2);
        i += 2;
      } else {
        tokens.push({ kind: "op", text: "=", ...span(i, i + 1) });
        i++;
      }
    } else if (c === CODE.lt || c === CODE.gt) {
      const next = text.charCodeAt(i + 1);
      const op: OpText = c === CODE.lt ? (next === CODE.eq ? "<=" : next === CODE.gt ? "<>" : "<") : next === CODE.eq ? ">=" : ">";
      tokens.push({ kind: "op", text: op, ...span(i, i + op.length) });
      i += op.length;
    } else if (SINGLE.has(c)) {
      tokens.push({ kind: "op", text: SINGLE.get(c)!, ...span(i, i + 1) });
      i++;
    } else {
      const codePoint = text.codePointAt(i)!;
      const width = codePoint > 0xffff ? 2 : 1;
      const code = TYPOGRAPHIC.has(codePoint) ? "typographic-character" : RESERVED.has(codePoint) ? "reserved-syntax" : "unexpected-character";
      report(code, i, i + width, { params: { codePoint } });
      bad(i, i + width);
      i += width;
    }
  }
  return { tokens, errors, steps };
}

function hasNonZeroMantissa(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === CODE.upperE || c === CODE.lowerE) return false;
    if (c > CODE.zero && c <= CODE.nine) return true;
  }
  return false;
}
