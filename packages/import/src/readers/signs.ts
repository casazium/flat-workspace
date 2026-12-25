import { because } from "../reasons.ts";
import type { Reporter } from "../report.ts";

/**
 * Signs people write in Markdown notes that CommonMark and GFM don't know (docs/design/guided-import.md, parts 1 and
 * 2; decision 0152): `[[links]]`, `==highlights==` and `%%hidden notes%%`. The parser knows nothing of them. They are
 * found in the source by their places, and the parsed text around them is cut there, so text that turns out to be
 * none of these is read exactly as it would be without this file.
 */

/** The parts of a parsed node used here; readers/markdown.ts's nodes fit it. */
export type SignNode = {
  type: string;
  value?: string | undefined;
  children?: SignNode[] | undefined;
  position?: { start: { line: number; offset?: number }; end?: { line?: number; offset?: number } } | undefined;
  /** Already cut: reading it again finds nothing more at its level. */
  cut?: boolean | undefined;
  /** A later piece of a text that was one: the report counts the text once. */
  piece?: boolean | undefined;
  sign?: Sign | undefined;
};

export type Sign = { kind: "link" | "highlight" | "hidden"; start: number; end: number; used: boolean; embed: boolean; raw: string };
type Range = { start: number; end: number };

const LINK = /!?\[\[([^[\]\r\n]{1,1000})\]\]/g;
/** Scripts written without spaces between words, where a sign can touch a letter. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const isWord = (c: string) => c !== "" && /[\p{L}\p{N}_]/u.test(c) && !UNSPACED.test(c);
const isSpace = (c: string) => c === "" || /\s/.test(c);

/** Whether the character at `at` is escaped: an odd number of backslashes right before it. */
function escaped(text: string, at: number): boolean {
  let n = 0;
  while (at - n > 0 && text.charCodeAt(at - n - 1) === 92) n++;
  return n % 2 === 1;
}

/** Places where exactly two of `sign` stand together. */
function pairs(text: string, sign: string): number[] {
  const out: number[] = [];
  for (let i = text.indexOf(sign + sign); i !== -1; i = text.indexOf(sign + sign, i)) {
    let end = i;
    while (text[end] === sign) end++;
    if (end - i === 2 && !escaped(text, i)) out.push(i);
    i = end;
  }
  return out;
}

/** Offsets of blank lines, which no sign reaches across. */
function blankLines(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\n[ \t>]*(?=\r?\n)/g)) out.push(m.index);
  return out;
}

/** Whether only a quote's or list's own signs stand before `at` on its line. */
function startsLine(text: string, at: number): boolean {
  // A look back of a fixed length, so one long line full of signs stays quick.
  const before = text.slice(Math.max(0, at - 200), at);
  const line = before.lastIndexOf("\n");
  return (line !== -1 || at <= 200) && /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)?$/.test(before.slice(line + 1));
}
const endsLine = (text: string, at: number): boolean => /^[ \t]*(?:\r?\n|$)/.test(text.slice(at, at + 200));

type Opening = { at: number; tight: boolean; line: boolean };

/** Highlights and hidden notes: an opening pair and the next one that closes it, within one paragraph. */
function between(text: string, kind: "highlight" | "hidden", skip: (at: number) => boolean, unclosed: number[]): Sign[] {
  const out: Sign[] = [];
  const blanks = blankLines(text);
  let blank = 0;
  let open: Opening | null = null;
  const drop = () => {
    if (open?.line && kind === "hidden") unclosed.push(open.at);
    open = null;
  };
  for (const at of pairs(text, kind === "highlight" ? "=" : "%")) {
    if (skip(at)) continue;
    let crossed = false;
    while (blank < blanks.length && blanks[blank]! < at) if (blanks[blank++]! > (open?.at ?? 0)) crossed = true;
    if (crossed) drop();
    const before = text.charAt(at - 1);
    const after = text.charAt(at + 2);
    const now = open as Opening | null;
    // Tight: the sign touches its words, and nothing outside touches the sign. A line: the note has its line to itself.
    const closesTight = now?.tight === true && !isSpace(before) && !isWord(after);
    const closesLine = kind === "hidden" && now?.line === true && endsLine(text, at + 2);
    if (now !== null && at > now.at + 2 && (closesTight || closesLine)) {
      out.push({ kind, start: now.at, end: at + 2, used: false, embed: false, raw: "" });
      open = null;
      continue;
    }
    const tight = !isWord(before) && (kind === "highlight" ? !isSpace(after) : /[\p{L}\p{N}[]/u.test(after));
    const line = kind === "hidden" && startsLine(text, at) && !endsLine(text, at + 2);
    if (tight || line) {
      drop();
      open = { at, tight, line };
    }
  }
  drop();
  return out;
}

/** What a character reference such as `&amp;` stands for, as the parser reads it; itself when it's none. */
export type Decode = (reference: string) => string;

/**
 * Where each source offset in `cuts` falls in a text node's value. The two differ by escapes, character references,
 * and the spaces and quote signs the parser takes off around line ends. Null when they can't be matched up, and
 * nothing is then cut.
 */
export function cutPlaces(source: string, start: number, value: string, cuts: readonly number[], decode: Decode): number[] | null {
  const out: number[] = [];
  let s = start;
  let v = 0;
  for (const cut of cuts) {
    while (s < cut) {
      const c = source.charAt(s);
      if (c === "\\" && /[!-/:-@[-`{-~]/.test(source.charAt(s + 1))) {
        if (value.charAt(v) !== source.charAt(s + 1)) return null;
        s += 2;
        v++;
        continue;
      }
      if (c === "&") {
        const reference = /^&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z0-9]{1,31});/.exec(source.slice(s, s + 40))?.[0];
        const decoded = reference === undefined ? undefined : decode(reference);
        if (reference !== undefined && decoded !== undefined && value.startsWith(decoded, v)) {
          s += reference.length;
          v += decoded.length;
          continue;
        }
      }
      if (c === " " || c === "\t") {
        // Spaces before a line end aren't in the value.
        const run = /^[ \t]+(?=\r?\n|\r)/.exec(source.slice(s, s + 1000))?.[0];
        if (run !== undefined) {
          s += run.length;
          continue;
        }
      }
      if (c !== value.charAt(v)) return null;
      s++;
      v++;
      if (c === "\n" || (c === "\r" && source.charAt(s) !== "\n")) while (/[ \t>]/.test(source.charAt(s))) s++;
    }
    if (s !== cut) return null;
    out.push(v);
  }
  return out;
}

const offsets = (node: SignNode): Range | null => {
  const start = node.position?.start.offset;
  const end = node.position?.end?.offset;
  return start === undefined || end === undefined ? null : { start, end };
};

const CODE = new Set(["code", "inlineCode", "yaml"]);
function codeRanges(root: SignNode): Range[] {
  const out: Range[] = [];
  const stack: SignNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const at = CODE.has(node.type) ? offsets(node) : null;
    if (at !== null) out.push(at);
    if (node.children) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Whether an offset is in one of the sorted ranges. */
function inside(ranges: readonly Range[], at: number): boolean {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (ranges[mid]!.start <= at) low = mid + 1;
    else high = mid;
  }
  return low > 0 && at < ranges[low - 1]!.end;
}

/**
 * Notes between two lines holding only `%%`, blanked out with every line kept, so the parser never sees them and the
 * places of everything else stay. Null when there are none; `at` has each note's line.
 */
export function withoutHiddenBlocks(text: string, root: SignNode): { text: string; at: number[] } | null {
  if (!text.includes("%%")) return null;
  const code = codeRanges(root);
  const marks = [...text.matchAll(/^ {0,3}%%[ \t]*$/gm)].filter((m) => !inside(code, m.index + m[0].indexOf("%")));
  if (marks.length < 2) return null;
  const parts: string[] = [];
  const at: number[] = [];
  let from = 0;
  let line = 1;
  let counted = 0;
  for (let i = 0; i + 1 < marks.length; i += 2) {
    const start = marks[i]!.index;
    const end = marks[i + 1]!.index + marks[i + 1]![0].length;
    for (; counted < start; counted++) if (text.charCodeAt(counted) === 10) line++;
    at.push(line);
    parts.push(text.slice(from, start), text.slice(start, end).replace(/[^\r\n]/g, " "));
    from = end;
  }
  parts.push(text.slice(from));
  return { text: parts.join(""), at };
}

export class Signs {
  private readonly source: string;
  private readonly decode: Decode;
  private readonly code: Range[];
  /** Every sign, by where it starts. */
  private readonly signs: Sign[];
  private readonly unclosed: number[] = [];
  /** Where notes were left out: nothing in them is named in the report. */
  private readonly left: Range[] = [];
  private lineStarts: number[] | null = null;

  constructor(source: string, root: SignNode, decode: Decode) {
    this.source = source;
    this.decode = decode;
    this.code = codeRanges(root);
    const inCode = (at: number) => inside(this.code, at);
    const links: Sign[] = [];
    for (const m of source.matchAll(LINK)) {
      let start = m.index;
      if (inCode(start) || m[1]!.trim() === "") continue;
      let embed = m[0].startsWith("!");
      if (escaped(source, start)) {
        // `\![[Name]]` is an exclamation mark, then a link; `\[[Name]]` is no link.
        if (!embed) continue;
        start++;
        embed = false;
      }
      links.push({ kind: "link", start, end: m.index + m[0].length, used: false, embed, raw: m[1]! });
    }
    this.signs = [...links, ...between(source, "highlight", inCode, []), ...between(source, "hidden", inCode, this.unclosed)].sort((a, b) => a.start - b.start || b.end - a.end);
  }

  private firstFrom(offset: number): number {
    let low = 0;
    let high = this.signs.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.signs[mid]!.start < offset) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  /**
   * Sibling nodes with each sign that lies wholly among them as one node, of type `sign:link`, `sign:highlight` or
   * `sign:hidden`, holding the nodes it covers. One that starts or ends inside another node is left for that node's own
   * children, or for `finish` to report.
   */
  split<N extends SignNode>(nodes: readonly N[]): N[] {
    if (nodes.length === 0 || nodes[0]!.cut || this.signs.length === 0) return nodes as N[];
    const places = nodes.map(offsets);
    const low = places.find((p) => p !== null)?.start;
    const high = places.findLast((p) => p !== null)?.end;
    if (low === undefined || high === undefined) return nodes as N[];
    const chosen: Sign[] = [];
    for (let i = this.firstFrom(low); i < this.signs.length && this.signs[i]!.start < high; i++) {
      const sign = this.signs[i]!;
      if (!sign.used && sign.end <= high && sign.start >= (chosen.at(-1)?.end ?? 0)) chosen.push(sign);
    }
    if (chosen.length === 0) return nodes as N[];
    const cuts = chosen.flatMap((s) => (s.kind === "highlight" ? [s.start, s.start + 2, s.end - 2, s.end] : [s.start, s.end]));
    const pieces: SignNode[] = [];
    let c = 0;
    nodes.forEach((node, i) => {
      const at = places[i];
      if (!at) return void pieces.push(node);
      while (c < cuts.length && cuts[c]! <= at.start) c++;
      const mine: number[] = [];
      while (c < cuts.length && cuts[c]! < at.end) mine.push(cuts[c++]!);
      const values = mine.length === 0 || node.type !== "text" ? null : cutPlaces(this.source, at.start, node.value ?? "", mine, this.decode);
      if (values === null) return void pieces.push(node);
      const whole = node.value ?? "";
      [at.start, ...mine].forEach((start, k) => {
        const position = { start: { line: k === 0 ? node.position!.start.line : this.lineOf(start), offset: start }, end: { offset: mine[k] ?? at.end } };
        pieces.push({ ...node, value: whole.slice(k === 0 ? 0 : values[k - 1], values[k] ?? whole.length), position, ...(k > 0 || node.piece ? { piece: true } : {}) });
      });
    });
    const out: SignNode[] = [];
    let p = 0;
    for (const sign of chosen) {
      while (p < pieces.length && (offsets(pieces[p]!)?.start ?? -1) < sign.start) out.push(pieces[p++]!);
      let end = p;
      while (end < pieces.length && (offsets(pieces[end]!)?.end ?? Infinity) < sign.end && pieces[end]!.type !== "html") end++;
      const covered = pieces.slice(p, end + 1);
      const first = covered[0] && offsets(covered[0]);
      const last = covered.at(-1) && offsets(covered.at(-1)!);
      if (first?.start !== sign.start || last?.end !== sign.end || covered.some((n) => n.type === "html")) continue;
      let children = covered;
      if (sign.kind === "highlight") {
        // Its own signs go; both are pieces of their own only when both were cut from text.
        const [opening, closing] = [covered[0]!, covered.at(-1)!];
        if (covered.length < 3 || opening.value !== "==" || closing.value !== "==") continue;
        children = covered.slice(1, -1);
      } else if (sign.kind === "link") {
        children = covered.map((n) => ({ ...n, cut: true }));
      }
      sign.used = true;
      if (sign.kind === "hidden") this.left.push(sign);
      out.push({ type: `sign:${sign.kind}`, sign, children, position: { start: { line: this.lineOf(sign.start), offset: sign.start }, end: { offset: sign.end } } });
      p = end + 1;
    }
    out.push(...pieces.slice(p));
    return out.map((n) => ({ ...n, cut: true })) as N[];
  }

  private lineOf(offset: number): number {
    if (this.lineStarts === null) {
      this.lineStarts = [0];
      for (let i = this.source.indexOf("\n"); i !== -1; i = this.source.indexOf("\n", i + 1)) this.lineStarts.push(i + 1);
    }
    let low = 0;
    let high = this.lineStarts.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.lineStarts[mid]! <= offset) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  /** After the page is read: what stayed as text with its signs, so nothing is lost without a word. */
  finish(report: Reporter): void {
    this.left.sort((a, b) => a.start - b.start);
    const kept = (at: number) => !inside(this.code, at) && !inside(this.left, at);
    for (const sign of this.signs) {
      if (sign.used || inside(this.left, sign.start)) continue;
      const line = this.lineOf(sign.start);
      // `[[1]](address)` and `[[1]][name]` are ordinary links whose words have brackets.
      if (sign.kind === "link" && !/[([]/.test(this.source.charAt(sign.end))) report.add("link", "approximate", { reason: because("bracket-link-not-read"), line, preserved: `[[${sign.raw}]]` });
      if (sign.kind === "hidden") report.add("hidden-note", "approximate", { reason: because("hidden-note-kept"), line });
    }
    for (const at of this.unclosed) if (kept(at)) report.add("hidden-note", "approximate", { reason: because("hidden-note-kept"), line: this.lineOf(at) });
    const math = pairs(this.source, "$").filter(kept);
    for (let i = 0; i + 1 < math.length; i += 2) report.add("math", "approximate", { reason: because("math-kept"), line: this.lineOf(math[i]!) });
    for (const m of this.source.matchAll(/(?:^|[ \t])\^(?=[A-Za-z0-9-]*[A-Za-z])[A-Za-z0-9-]{3,64}[ \t]*$/gm)) if (kept(m.index + m[0].indexOf("^"))) report.add("block-label", "approximate", { reason: because("block-label-kept"), line: this.lineOf(m.index) });
  }
}
