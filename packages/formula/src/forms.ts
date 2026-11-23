import { encodeName, isPropertyIdShape, isWritableName, scan, type Token } from "./lexer.ts";
import { LIMITS } from "./limits.ts";
import { firstLoneSurrogate, parseFormula, parseTokens } from "./parser.ts";
import { references } from "./print.ts";
import { checkArity, LANGUAGE_VERSION } from "./registry.ts";
import type { Diagnostic, DiagnosticCode, Fix, Span } from "./tree.ts";

/** Stored and display forms (design section 4). Only reference and separator tokens are ever rewritten. */

export type ReferenceStatus = "bound" | "deleted" | "missing";

export type Segment =
  /** Typed text; any [name] in it resolves on save. */
  | { t: "text"; text: string }
  /** `status` and `label` are for display. They're recomputed from the properties and never trusted. */
  | { t: "ref"; id: string; label: string; status: ReferenceStatus };

export type PropertyEntry = { id: string; name: string | null; state: "live" | "deleted" | "tombstone" };
/** The properties of this database only, including soft-deleted ones and tombstones. */
export type PropertyContext = readonly PropertyEntry[];

export type SegmentPosition = { segment: number; offset: number };
export type SegmentFix = { edits: { start: SegmentPosition; end: SegmentPosition; text: string }[] };
export type SegmentDiagnostic = { code: DiagnosticCode; start: SegmentPosition; end: SegmentPosition; params?: Record<string, string | number>; fixes?: SegmentFix[] };

export type StoredResult = { ok: true; source: string; warnings: SegmentDiagnostic[] } | { ok: false; errors: SegmentDiagnostic[]; warnings: SegmentDiagnostic[] };
export type ValidationResult = { ok: true } | { ok: false; errors: Diagnostic[] };
export type RewriteResult = { ok: true; source: string } | { ok: false; errors: Diagnostic[] };

/** One code point at a time, with no context rules, so the mapping can't change a string's structure. */
function foldName(name: string): string {
  let out = "";
  for (const char of name) {
    if (char === "ς") {
      out += "σ";
      continue;
    }
    const lower = char.toLowerCase();
    out += [...lower].length === 1 ? lower : char;
  }
  return out;
}

class Index {
  private readonly byId = new Map<string, PropertyEntry>();
  private readonly exact = new Map<string, string[]>();
  private readonly folded = new Map<string, string[]>();

  constructor(properties: PropertyContext) {
    for (const entry of properties) {
      this.byId.set(entry.id, entry);
      if (entry.state !== "live" || entry.name === null) continue;
      const nfc = entry.name.normalize("NFC");
      push(this.exact, nfc, entry.id);
      push(this.folded, foldName(nfc), entry.id);
    }
  }

  status(id: string): ReferenceStatus {
    const entry = this.byId.get(id);
    return !entry ? "missing" : entry.state === "live" ? "bound" : "deleted";
  }

  /** `[name]` when that text resolves back to this property, otherwise `[#id]`. */
  printed(id: string): string {
    const entry = this.byId.get(id);
    if (entry?.state === "live" && entry.name !== null && isPropertyIdShape(id) && isWritableName(entry.name) && this.exact.get(entry.name.normalize("NFC"))?.length === 1) {
      return `[${encodeName(entry.name)}]`;
    }
    return `[#${id}]`;
  }

  resolve(name: string): { id: string } | { code: "ambiguous-name" | "unresolved-name"; candidates: string[] } {
    const nfc = name.normalize("NFC");
    const exact = this.exact.get(nfc);
    if (exact?.length === 1) return { id: exact[0]! };
    if (exact) return { code: "ambiguous-name", candidates: exact };
    const folded = this.folded.get(foldName(nfc));
    if (folded?.length === 1) return { id: folded[0]! };
    if (folded) return { code: "ambiguous-name", candidates: folded };
    return { code: "unresolved-name", candidates: [] };
  }
}

function push(map: Map<string, string[]>, key: string, id: string): void {
  const list = map.get(key);
  if (list) list.push(id);
  else map.set(key, [id]);
}

/** Ids that are reference tokens in the parsed source. A string literal containing an id grants nothing. */
function previousIds(previousSource: string): Set<string> {
  const parsed = parseFormula(previousSource);
  if (!parsed.ok) return new Set();
  return new Set(references(parsed.tree).filter((r) => r.by === "id").map((r) => r.key));
}

const idAllowed = (id: string, index: Index, previous: ReadonlySet<string>) => index.status(id) !== "missing" || previous.has(id);

export function toDisplay(stored: string, properties: PropertyContext): Segment[] {
  if (stored === "") return [];
  const index = new Index(properties);
  const segments: Segment[] = [];
  let at = 0;
  for (const token of scan(stored).tokens) {
    if (token.kind !== "ref" || token.by !== "id") continue;
    if (token.start > at) segments.push({ t: "text", text: stored.slice(at, token.start) });
    segments.push({ t: "ref", id: token.key, label: index.printed(token.key), status: index.status(token.key) });
    at = token.end;
  }
  if (at < stored.length) segments.push({ t: "text", text: stored.slice(at) });
  return segments;
}

/**
 * The text a person sees, using current names. To copy a draft as plain text, first check that `toStored` accepts it:
 * an invalid draft's text can read as something else, such as a chip inside an open string.
 */
export function displayText(segments: readonly Segment[], properties: PropertyContext): string {
  const index = new Index(properties);
  return segments.map((segment) => (segment.t === "text" ? segment.text : index.printed(segment.id))).join("");
}

export function toStored(segments: readonly Segment[], properties: PropertyContext, previousSource: string): StoredResult {
  // Coordinates: each text unit is one position and each ref is one, so a token maps back to the caller's segments.
  const starts: number[] = [];
  let length = 0;
  let onlySpace = true;
  for (const segment of segments) {
    starts.push(length);
    length += segment.t === "text" ? segment.text.length : 1;
    if (segment.t === "ref" || segment.text.trim() !== "" || hasOtherSpace(segment.text)) onlySpace = false;
  }
  if (onlySpace) return { ok: true, source: "", warnings: [] };

  const locate = (position: number, isEnd: boolean): SegmentPosition => {
    const target = isEnd ? position - 1 : position;
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid]! <= target) low = mid;
      else high = mid - 1;
    }
    // Empty text segments share a start with what follows; use the last one that contains the position.
    return { segment: low, offset: position - starts[low]! };
  };
  const range = (span: Span) => {
    const start = locate(span.start, false);
    return { start, end: span.end > span.start ? locate(span.end, true) : start };
  };
  type Located = { code: DiagnosticCode; span: Span; params?: Record<string, string | number>; fixes?: Fix[] };
  const toSegment = (d: Located): SegmentDiagnostic => ({
    code: d.code,
    ...range(d.span),
    ...(d.params ? { params: d.params } : {}),
    ...(d.fixes ? { fixes: d.fixes.map((fix) => ({ edits: fix.edits.map((edit) => ({ ...range(edit.span), text: edit.text })) })) } : {}),
  });
  const failed = (errors: Located[], warnings: Diagnostic[] = []): StoredResult => ({
    ok: false,
    errors: errors.map(toSegment),
    warnings: warnings.map(toSegment),
  });

  let textUnits = 0;
  for (const segment of segments) if (segment.t === "text") textUnits += segment.text.length;
  if (textUnits > LIMITS.rawUnits) return failed([{ code: "source-too-long", span: { start: 0, end: length }, params: { limit: LIMITS.rawUnits } }]);

  // Adjacent text is merged first; each run is lexed alone; a ref is always exactly one token.
  type Piece = { kind: "text"; text: string; base: number; tokens: Token[] } | { kind: "ref"; token: Extract<Token, { kind: "ref" }> };
  const pieces: Piece[] = [];
  const tokens: Token[] = [];
  const lexErrors: Diagnostic[] = [];
  let i = 0;
  while (i < segments.length) {
    const segment = segments[i]!;
    if (segment.t === "ref") {
      const token = { kind: "ref" as const, by: "id" as const, key: segment.id, start: starts[i]!, end: starts[i]! + 1 };
      pieces.push({ kind: "ref", token });
      tokens.push(token);
      i++;
      continue;
    }
    const base = starts[i]!;
    let text = "";
    while (i < segments.length && segments[i]!.t === "text") text += (segments[i++] as { text: string }).text;
    const lone = firstLoneSurrogate(text);
    if (lone !== -1) return failed([{ code: "ill-formed-unicode", span: { start: base + lone, end: base + lone + 1 } }]);
    const run = scan(text, base);
    pieces.push({ kind: "text", text, base, tokens: run.tokens });
    for (const token of run.tokens) tokens.push(token); // a spread would overflow the stack on a large paste
    for (const error of run.errors) lexErrors.push(error);
  }

  let units = length;
  for (const piece of pieces) {
    if (piece.kind === "text") for (const token of piece.tokens) if (token.kind === "ref") units -= token.end - token.start - 1;
  }
  const parsed = parseTokens({ tokens, lexErrors: lexErrors.slice(0, LIMITS.diagnostics), units, extent: { start: 0, end: length } }).result;
  if (!parsed.ok) return failed(parsed.errors, parsed.warnings);

  const index = new Index(properties);
  const previous = previousIds(previousSource);
  const errors: { code: DiagnosticCode; span: Span; params?: Record<string, string | number> }[] = [];
  const targetOf = (token: Extract<Token, { kind: "ref" }>): string | null => {
    const span = { start: token.start, end: token.end };
    if (token.by === "id") {
      if (isPropertyIdShape(token.key) && idAllowed(token.key, index, previous)) return token.key;
      errors.push({ code: "unknown-id", span, params: { id: token.key } });
      return null;
    }
    const resolved = index.resolve(token.key);
    if ("id" in resolved) {
      if (isPropertyIdShape(resolved.id)) return resolved.id;
      errors.push({ code: "unknown-id", span, params: { id: resolved.id } });
      return null;
    }
    errors.push({ code: resolved.code, span, params: { name: token.key, candidates: resolved.candidates.join(",") } });
    return null;
  };

  let out = "";
  for (const piece of pieces) {
    if (piece.kind === "ref") {
      const id = targetOf(piece.token);
      if (id !== null) out += `[#${id}]`;
      continue;
    }
    let at = 0;
    for (const token of piece.tokens) {
      const replacement = token.kind === "ref" ? targetOf(token) : token.kind === "op" && token.text === "," ? ";" : undefined;
      if (replacement === undefined) continue;
      out += piece.text.slice(at, token.start - piece.base);
      if (replacement !== null) out += token.kind === "ref" ? `[#${replacement}]` : replacement;
      at = token.end - piece.base;
    }
    out += piece.text.slice(at);
  }
  if (errors.length > 0) return failed(errors.slice(0, LIMITS.diagnostics), parsed.warnings);
  return { ok: true, source: out, warnings: parsed.warnings.map(toSegment) };
}

/** Whitespace `trim` removes but the grammar doesn't allow, such as a non-breaking space, is still an error to report. */
function hasOtherSpace(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c !== 32 && c !== 9 && c !== 10 && c !== 13) return true;
  }
  return false;
}

export function validateStored(definition: { languageVersion: number; source: string }, properties: PropertyContext, previousSource: string): ValidationResult {
  const { languageVersion, source } = definition;
  const whole = { start: 0, end: source.length };
  if (!Number.isInteger(languageVersion) || languageVersion < 1 || languageVersion > LANGUAGE_VERSION || (source === "" && languageVersion !== 1)) {
    return { ok: false, errors: [{ code: "language-version", span: whole, params: { languageVersion } }] };
  }
  if (source === "") return { ok: true };
  const parsed = parseFormula(source);
  if (!parsed.ok) return { ok: false, errors: parsed.errors };
  const errors: Diagnostic[] = [];
  for (const token of scan(source).tokens) {
    if (token.kind === "op" && token.text === ",") errors.push({ code: "comma-in-stored", span: { start: token.start, end: token.end } });
  }
  const index = new Index(properties);
  const previous = previousIds(previousSource);
  for (const ref of references(parsed.tree)) {
    if (ref.by === "name") errors.push({ code: "name-in-stored", span: ref.span, params: { name: ref.key } });
    else if (!idAllowed(ref.key, index, previous)) errors.push({ code: "unknown-id", span: ref.span, params: { id: ref.key } });
  }
  errors.push(...checkArity(parsed.tree, languageVersion));
  return errors.length > 0 ? { ok: false, errors: errors.slice(0, LIMITS.diagnostics) } : { ok: true };
}

/** Substitute ids simultaneously, so a swap works in one pass. Takes valid stored source. No partial output on failure. */
export function rewriteRefs(source: string, idMap: ReadonlyMap<string, string>): RewriteResult {
  const whole = { start: 0, end: source.length };
  for (const [from, to] of idMap) {
    if (!isPropertyIdShape(to)) return { ok: false, errors: [{ code: "unknown-id", span: whole, params: { id: from, target: to } }] };
  }
  if (source === "") return { ok: true, source: "" };
  const parsed = parseFormula(source);
  if (!parsed.ok) return { ok: false, errors: parsed.errors };
  const errors: Diagnostic[] = [];
  let out = "";
  let at = 0;
  for (const token of scan(source).tokens) {
    if (token.kind === "op" && token.text === ",") errors.push({ code: "comma-in-stored", span: { start: token.start, end: token.end } });
    if (token.kind !== "ref") continue;
    if (token.by === "name") {
      errors.push({ code: "name-in-stored", span: { start: token.start, end: token.end }, params: { name: token.key } });
      continue;
    }
    const to = idMap.get(token.key);
    if (to === undefined) continue;
    out += `${source.slice(at, token.start)}[#${to}]`;
    at = token.end;
  }
  if (errors.length > 0) return { ok: false, errors: errors.slice(0, LIMITS.diagnostics) };
  return { ok: true, source: out + source.slice(at) };
}
