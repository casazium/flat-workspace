import { foldCodePoint, isLetter, isLetterOrMark, lowerCodePoint, titleCodePoint, upperCodePoint } from "./eval/unicode.ts";
import type { Value } from "./eval/value.ts";
import type { Node } from "./tree.ts";

/** A compact form for expected trees. Corpus expectations are written by hand in this notation. */
export function sexpr(node: Node | null): string {
  if (node === null) return "_";
  switch (node.k) {
    case "number":
      return node.raw;
    case "string":
      return JSON.stringify(node.value);
    case "logical":
      return node.value ? "TRUE" : "FALSE";
    case "error":
      return node.code;
    case "ref":
      return `${node.by === "id" ? "#" : "@"}${JSON.stringify(node.key)}`;
    case "call":
      return `(${[node.name, ...node.args.map(sexpr)].join(" ")})`;
    case "unary":
      return `(${node.op === "-" ? "neg" : "pos"} ${sexpr(node.arg)})`;
    case "percent":
      return `(% ${sexpr(node.arg)})`;
    case "paren":
      return `(paren ${sexpr(node.arg)})`;
    case "binary":
      return `(${node.op} ${sexpr(node.left)} ${sexpr(node.right)})`;
  }
}

/** The same tree with `paren` nodes removed, for comparing grouping. */
export function withoutParens(node: Node | null): Node | null {
  if (node === null) return null;
  switch (node.k) {
    case "paren":
      return withoutParens(node.arg);
    case "unary":
    case "percent":
      return { ...node, arg: withoutParens(node.arg)! };
    case "binary":
      return { ...node, left: withoutParens(node.left)!, right: withoutParens(node.right)! };
    case "call":
      return { ...node, args: node.args.map(withoutParens) };
    default:
      return node;
  }
}

/** A small seeded generator, so a failing case reproduces. */
export function rng(seed: number): (n: number) => number {
  let state = seed >>> 0;
  return (n) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}

/** The corpus's expected-value notation. A date-tagged Empty and an Error's reason are part of the value. */
export type ExpectedValue =
  | { number: number }
  | { text: string }
  | { logical: boolean }
  | { date: string }
  | { datetime: string }
  | { empty: true; date?: true }
  | { error: string; reason?: string };

/** The fixed evaluation context of the corpus: clock, zone, schema and the one row. */
export type CorpusContext = {
  clockUtc: string;
  zone: string;
  properties: readonly { id: string; name: string; type: string; options?: readonly { id: string; name: string }[] }[];
  row: Readonly<Record<string, unknown>>;
};
export type CorpusFile = { context: CorpusContext; expected: Readonly<Record<string, ExpectedValue>> };

export function encodeValue(value: Value): ExpectedValue | null {
  if (typeof value === "number") return { number: value };
  if (typeof value === "string") return { text: value };
  if (typeof value === "boolean") return { logical: value };
  switch (value.t) {
    case "date":
      return { date: new Date(value.days * 86_400_000).toISOString().slice(0, 10) };
    case "datetime":
      return { datetime: new Date(value.ms).toISOString() };
    case "empty":
      return value.date ? { empty: true, date: true } : { empty: true };
    case "error":
      return value.reason === undefined ? { error: value.code } : { error: value.code, reason: value.reason };
    case "list":
      return null;
  }
}

/** Exact comparison: `-0` differs from 0, and NaN is never hidden by JSON. */
export function sameExpected(a: ExpectedValue | null, b: ExpectedValue): boolean {
  if (a === null) return false;
  const left = Object.entries(a);
  if (left.length !== Object.keys(b).length) return false;
  return left.every(([key, value]) => Object.hasOwn(b, key) && Object.is(value, (b as Record<string, unknown>)[key]));
}

/**
 * Checks the corpus against an evaluator, or against none while it is being built.
 * The evaluator receives the file's context. A pending formula must not pass, so a stale entry fails the build.
 */
export function checkCorpus(file: CorpusFile, pending: readonly string[], run: ((source: string, context: CorpusContext) => Value) | null): string[] {
  const problems: string[] = [];
  const waiting = new Set(pending);
  if (waiting.size !== pending.length) problems.push("duplicate pending entry");
  for (const source of waiting) if (!Object.hasOwn(file.expected, source)) problems.push(`unknown pending entry: ${source}`);
  for (const [source, want] of Object.entries(file.expected)) {
    if (run === null) {
      if (!waiting.has(source)) problems.push(`no evaluator for: ${source}`);
      continue;
    }
    let passes = false;
    try {
      passes = sameExpected(encodeValue(run(source, file.context)), want);
    } catch {
      passes = false;
    }
    if (waiting.has(source) && passes) problems.push(`stale pending entry: ${source}`);
    if (!waiting.has(source) && !passes) problems.push(`wrong result: ${source}`);
  }
  return problems;
}

export type PlatformDifferences = Record<"upper" | "lower" | "fold" | "letter" | "letterOrMark" | "titleVsUpper", number[]>;

const single = (text: string): number | null => {
  const cp = text.codePointAt(0)!;
  return String.fromCodePoint(cp).length === text.length ? cp : null;
};

/**
 * Where the pinned tables differ from the running engine's own Unicode. Test code only: the engine is an independent
 * source for the tables, and each engine's Unicode version has a reviewed list of expected differences.
 */
export function platformDifferences(): PlatformDifferences {
  const found: PlatformDifferences = { upper: [], lower: [], fold: [], letter: [], letterOrMark: [], titleVsUpper: [] };
  const letter = /^\p{L}$/u;
  const letterOrMark = /^[\p{L}\p{M}]$/u;
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const text = String.fromCodePoint(cp);
    const upper = single(text.toUpperCase());
    const lower = single(text.toLowerCase());
    if (upper !== null && upper !== upperCodePoint(cp)) found.upper.push(cp);
    if (lower !== null && lower !== lowerCodePoint(cp)) found.lower.push(cp);
    if (letter.test(text) !== isLetter(cp)) found.letter.push(cp);
    if (letterOrMark.test(text) !== isLetterOrMark(cp)) found.letterOrMark.push(cp);
    if (titleCodePoint(cp) !== upperCodePoint(cp)) found.titleVsUpper.push(cp);
    const folded = foldCodePoint(cp);
    if (folded !== cp && !new RegExp(`^\\u{${cp.toString(16)}}$`, "iu").test(String.fromCodePoint(folded))) found.fold.push(cp);
    if (folded === cp && lower !== null && lower !== cp && foldCodePoint(lower) !== cp) found.fold.push(cp);
  }
  return found;
}

/**
 * The time limit for the fuel benchmark's long checks (src/bench), in ms. On a loaded GitHub-hosted runner they ran
 * past the earlier 120 s and timed out twice on 2026-12-10. The checks are exact, so a slow runner can only make them
 * late, not wrong; the limit is there to catch a check that hangs.
 */
export const BENCH_TEST_TIMEOUT_MS = 300_000;
