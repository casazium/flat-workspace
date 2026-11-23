/** The syntax tree and diagnostics (design section 5). Plain JSON, owned by us, and never stored. */

export type Span = { start: number; end: number };

export const ERROR_CODES = ["#N/A", "#DIV/0!", "#VALUE!", "#REF!", "#NAME?", "#NUM!"] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const BINARY_OPS = ["=", "<>", "<", "<=", ">", ">=", "&", "+", "-", "*", "/", "^"] as const;
export type BinaryOp = (typeof BINARY_OPS)[number];

export type Node =
  | { k: "number"; value: number; raw: string; span: Span }
  | { k: "string"; value: string; span: Span }
  | { k: "logical"; value: boolean; span: Span }
  | { k: "error"; code: ErrorCode; span: Span }
  /** `key` is decoded; an id key has no leading "#". */
  | { k: "ref"; by: "id" | "name"; key: string; span: Span }
  /** `name` is uppercased; a null argument is an empty one. */
  | { k: "call"; name: string; args: (Node | null)[]; span: Span }
  | { k: "unary"; op: "+" | "-"; arg: Node; span: Span }
  | { k: "percent"; arg: Node; span: Span }
  | { k: "binary"; op: BinaryOp; left: Node; right: Node; span: Span }
  | { k: "paren"; arg: Node; span: Span };

export type RefNode = Extract<Node, { k: "ref" }>;

export type DiagnosticCode =
  | "arity"
  | "ambiguous-name"
  | "ambiguous-power"
  | "bad-id-reference"
  | "bad-reference-character"
  | "bare-identifier"
  | "chained-comparison"
  | "chained-power"
  | "comma-between-numbers"
  | "comma-in-stored"
  | "double-equals"
  | "empty-expression"
  | "empty-reference"
  | "error-literal-case"
  | "expected-close-paren"
  | "ill-formed-unicode"
  | "language-version"
  | "mixed-separators"
  | "name-in-stored"
  | "nesting-too-deep"
  | "nul-in-string"
  | "number-bad-exponent"
  | "number-overflow"
  | "number-trailing-dot"
  | "number-underflow"
  | "percent-run-too-long"
  | "prefix-run-too-long"
  | "reference-too-long"
  | "reserved-syntax"
  | "source-too-long"
  | "space-before-paren"
  | "too-many-arguments"
  | "too-many-references"
  | "too-many-tokens"
  | "typographic-character"
  | "unexpected-character"
  | "unexpected-end"
  | "unexpected-token"
  | "unknown-function"
  | "unknown-id"
  | "unresolved-name"
  | "unsupported-error-literal"
  | "unterminated-reference"
  | "unterminated-string"
  | "wrong-arrow";

export type Edit = { span: Span; text: string };
/** One way to fix a diagnostic: apply all its edits. Insertions and replacements only, so they work around reference chips. */
export type Fix = { edits: Edit[] };

export type Diagnostic = {
  code: DiagnosticCode;
  span: Span;
  params?: Record<string, string | number>;
  fixes?: Fix[];
};

export type ParseResult =
  | { ok: true; tree: Node | null; warnings: Diagnostic[] }
  | { ok: false; errors: Diagnostic[]; warnings: Diagnostic[] };
