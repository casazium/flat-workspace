import { scan, type OpText, type Token } from "./lexer.ts";
import { LIMITS } from "./limits.ts";
import type { BinaryOp, Diagnostic, Fix, Node, ParseResult, Span } from "./tree.ts";

/**
 * Recursive descent over the token stream (design section 3). Recursion happens only on "(" and calls, whose depth
 * is checked on entry; operator chains and prefix runs are loops, so input alone can't overflow the stack.
 */

class Stop extends Error {}

const COMPARE: ReadonlySet<OpText> = new Set<OpText>(["=", "<>", "<", "<=", ">", ">="]);
const CHAIN_LEVEL: ReadonlyMap<OpText, number> = new Map<OpText, number>([["&", 1], ["+", 2], ["-", 2], ["*", 3], ["/", 3]]);

export type TokenInput = {
  tokens: Token[];
  lexErrors: Diagnostic[];
  /** Length with each reference counted as one unit. */
  units: number;
  /** The whole input, for diagnostics about all of it. */
  extent: Span;
};

export type ParseStats = { result: ParseResult; steps: number };

export function firstLoneSurrogate(text: string): number {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return i;
    } else if (c >= 0xdc00 && c <= 0xdfff) return i;
  }
  return -1;
}

export function measuredUnits(source: string, tokens: readonly Token[]): number {
  let units = source.length;
  for (const token of tokens) if (token.kind === "ref") units -= token.end - token.start - 1;
  return units;
}

const insert = (at: number, text: string) => ({ span: { start: at, end: at }, text });
const wrap = (start: number, end: number): Fix => ({ edits: [insert(start, "("), insert(end, ")")] });
const replace = (span: Span, text: string): Fix => ({ edits: [{ span, text }] });

export function parseTokens({ tokens, lexErrors, units, extent }: TokenInput): ParseStats {
  const warnings: Diagnostic[] = [];
  let steps = 0;
  const fail = (errors: Diagnostic[]): ParseStats => ({ result: { ok: false, errors, warnings }, steps });

  const first = tokens[0];
  const hasIntro = first?.kind === "op" && first.text === "=";
  const end = tokens.at(-1)?.end ?? extent.end;
  const count = tokens.length - (hasIntro ? 1 : 0);
  const limitErrors: Diagnostic[] = [];
  if (units > LIMITS.sourceUnits) limitErrors.push({ code: "source-too-long", span: extent, params: { limit: LIMITS.sourceUnits } });
  if (count > LIMITS.tokens) limitErrors.push({ code: "too-many-tokens", span: extent, params: { limit: LIMITS.tokens } });
  let references = 0;
  for (const token of tokens) if (token.kind === "ref") references++;
  if (references > LIMITS.references) limitErrors.push({ code: "too-many-references", span: extent, params: { limit: LIMITS.references } });
  if (limitErrors.length > 0) return fail([...limitErrors, ...lexErrors].slice(0, LIMITS.diagnostics));
  if (lexErrors.length > 0) return fail(lexErrors);

  let at = hasIntro ? 1 : 0;
  let depth = 0;
  const failure: { error?: Diagnostic } = {};
  const stop = (diagnostic: Diagnostic): never => {
    failure.error = diagnostic;
    throw new Stop();
  };
  const peek = (): Token | undefined => tokens[at];
  const isOp = (token: Token | undefined, text: OpText): boolean => token?.kind === "op" && token.text === text;
  const advance = (): Token => {
    steps++;
    return tokens[at++]!;
  };
  const tokenSpan = (token: Token): Span => ({ start: token.start, end: token.end });
  const unexpected = (): never => {
    const token = peek();
    return token ? stop({ code: "unexpected-token", span: tokenSpan(token) }) : stop({ code: "unexpected-end", span: { start: end, end } });
  };
  const missingClose = (): never => stop({ code: "expected-close-paren", span: { start: end, end }, fixes: [{ edits: [insert(end, ")")] }] });

  const enter = (token: Token) => {
    if (++depth > LIMITS.nesting) stop({ code: "nesting-too-deep", span: tokenSpan(token), params: { limit: LIMITS.nesting } });
  };

  const parseCall = (name: Extract<Token, { kind: "name" }>): Node => {
    const open = advance();
    enter(open);
    const upper = name.text.toUpperCase();
    const args: (Node | null)[] = [];
    let separator: ";" | "," | null = null;
    let closing: Token;
    if (isOp(peek(), ")")) closing = advance();
    else {
      for (;;) {
        const next = peek();
        const empty = isOp(next, ";") || isOp(next, ",") || isOp(next, ")");
        args.push(empty ? null : parseExpression());
        if (args.length > LIMITS.arguments) stop({ code: "too-many-arguments", span: { start: name.start, end: peek()?.end ?? end }, params: { limit: LIMITS.arguments } });
        const after = peek();
        if (isOp(after, ";") || isOp(after, ",")) {
          const text = (after as Extract<Token, { kind: "op" }>).text as ";" | ",";
          if (separator !== null && separator !== text) stop({ code: "mixed-separators", span: tokenSpan(after!), fixes: [replace(tokenSpan(after!), separator)] });
          separator = text;
          advance();
          continue;
        }
        if (isOp(after, ")")) {
          closing = advance();
          break;
        }
        return after ? stop({ code: "unexpected-token", span: tokenSpan(after) }) : missingClose();
      }
    }
    depth--;
    const span = { start: name.start, end: closing.end };
    if (args.length === 0 && (upper === "TRUE" || upper === "FALSE")) return { k: "logical", value: upper === "TRUE", span };
    if (separator === "," && args.length >= 2 && args.every((arg) => arg?.k === "number")) warnings.push({ code: "comma-between-numbers", span });
    return { k: "call", name: upper, args, span };
  };

  const parsePrimary = (): Node => {
    const token = peek();
    if (!token) return unexpected();
    switch (token.kind) {
      case "number":
        advance();
        return { k: "number", value: token.value, raw: token.raw, span: tokenSpan(token) };
      case "string":
        advance();
        return { k: "string", value: token.value, span: tokenSpan(token) };
      case "error":
        advance();
        return { k: "error", code: token.code, span: tokenSpan(token) };
      case "ref":
        advance();
        return { k: "ref", by: token.by, key: token.key, span: tokenSpan(token) };
      case "name": {
        advance();
        const next = peek();
        if (isOp(next, "(")) {
          if (next!.start === token.end) return parseCall(token);
          const gap = { start: token.end, end: next!.start };
          return stop({ code: "space-before-paren", span: gap, fixes: [replace(gap, "")] });
        }
        const upper = token.text.toUpperCase();
        if (upper === "TRUE" || upper === "FALSE") return { k: "logical", value: upper === "TRUE", span: tokenSpan(token) };
        return stop({ code: "bare-identifier", span: tokenSpan(token), params: { name: token.text }, fixes: [replace(tokenSpan(token), `[${token.text}]`)] });
      }
      case "op": {
        if (token.text !== "(") return unexpected();
        advance();
        enter(token);
        const arg = parseExpression();
        const close = peek();
        if (!isOp(close, ")")) return close ? stop({ code: "unexpected-token", span: tokenSpan(close) }) : missingClose();
        advance();
        depth--;
        return { k: "paren", arg, span: { start: token.start, end: close!.end } };
      }
      default:
        return unexpected();
    }
  };

  const parsePostfix = (): Node => {
    const ops: Extract<Token, { kind: "op" }>[] = [];
    while (isOp(peek(), "+") || isOp(peek(), "-")) {
      const op = advance() as Extract<Token, { kind: "op" }>;
      ops.push(op);
      if (ops.length > LIMITS.prefixRun) stop({ code: "prefix-run-too-long", span: tokenSpan(op), params: { limit: LIMITS.prefixRun } });
    }
    let node = parsePrimary();
    for (let i = ops.length - 1; i >= 0; i--) {
      const op = ops[i]!;
      node = { k: "unary", op: op.text as "+" | "-", arg: node, span: { start: op.start, end: node.span.end } };
    }
    let run = 0;
    while (isOp(peek(), "%")) {
      const op = advance();
      if (++run > LIMITS.percentRun) stop({ code: "percent-run-too-long", span: tokenSpan(op), params: { limit: LIMITS.percentRun } });
      node = { k: "percent", arg: node, span: { start: node.span.start, end: op.end } };
    }
    return node;
  };

  /** Where the operand starts after its leading prefix operators, or null if it has none. */
  const afterPrefix = (node: Node): number | null => {
    let n = node;
    while (n.k === "percent") n = n.arg;
    if (n.k !== "unary") return null;
    while (n.k === "unary") n = n.arg;
    return n.span.start;
  };

  const parsePower = (): Node => {
    const left = parsePostfix();
    if (!isOp(peek(), "^")) return left;
    advance();
    const right = parsePostfix();
    const span = { start: left.span.start, end: right.span.end };
    const rest = afterPrefix(left);
    if (rest !== null) stop({ code: "ambiguous-power", span, fixes: [wrap(left.span.start, left.span.end), wrap(rest, right.span.end)] });
    if (isOp(peek(), "^")) stop({ code: "chained-power", span: tokenSpan(peek()!), fixes: [wrap(span.start, span.end)] });
    return { k: "binary", op: "^", left, right, span };
  };

  /** Precedence climbing over "&", "+ -" and "* /": left-associative, and only one stack frame per nesting level. */
  const parseChain = (minimum: number): Node => {
    let node = parsePower();
    for (;;) {
      const token = peek();
      const level = token?.kind === "op" ? CHAIN_LEVEL.get(token.text) : undefined;
      if (level === undefined || level < minimum) return node;
      advance();
      const right = parseChain(level + 1);
      node = { k: "binary", op: (token as Extract<Token, { kind: "op" }>).text as BinaryOp, left: node, right, span: { start: node.span.start, end: right.span.end } };
    }
  };

  function parseExpression(): Node {
    const left = parseChain(1);
    const token = peek();
    if (token?.kind !== "op" || !COMPARE.has(token.text)) return left;
    advance();
    const right = parseChain(1);
    const span = { start: left.span.start, end: right.span.end };
    const again = peek();
    if (again?.kind === "op" && COMPARE.has(again.text)) stop({ code: "chained-comparison", span: tokenSpan(again), fixes: [wrap(span.start, span.end)] });
    return { k: "binary", op: token.text as BinaryOp, left, right, span };
  }

  if (at >= tokens.length) return fail([{ code: "empty-expression", span: extent }]);
  try {
    const tree = parseExpression();
    if (at < tokens.length) unexpected();
    return { result: { ok: true, tree, warnings }, steps };
  } catch (caught) {
    if (caught instanceof Stop) return fail([failure.error!]);
    // The caller was already deep in its own stack. Never throw: report it as too deep to parse here.
    if (caught instanceof RangeError) return fail([{ code: "nesting-too-deep", span: extent, params: { limit: LIMITS.nesting } }]);
    throw caught;
  }
}

export function parseWithStats(source: string): ParseStats {
  if (source === "") return { result: { ok: true, tree: null, warnings: [] }, steps: 0 };
  const extent = { start: 0, end: source.length };
  if (source.length > LIMITS.rawUnits) {
    return { result: { ok: false, errors: [{ code: "source-too-long", span: extent, params: { limit: LIMITS.rawUnits } }], warnings: [] }, steps: 0 };
  }
  const lone = firstLoneSurrogate(source);
  if (lone !== -1) return { result: { ok: false, errors: [{ code: "ill-formed-unicode", span: { start: lone, end: lone + 1 } }], warnings: [] }, steps: lone };
  const { tokens, errors, steps } = scan(source);
  const parsed = parseTokens({ tokens, lexErrors: errors, units: measuredUnits(source, tokens), extent });
  return { result: parsed.result, steps: steps + parsed.steps };
}

/** Parse a formula. Never throws. `""` is the one special case: no formula yet, with a null tree. */
export function parseFormula(source: string): ParseResult {
  try {
    return parseWithStats(source).result;
  } catch (caught) {
    if (!(caught instanceof RangeError)) throw caught;
    return { ok: false, errors: [{ code: "nesting-too-deep", span: { start: 0, end: source.length }, params: { limit: LIMITS.nesting } }], warnings: [] };
  }
}
