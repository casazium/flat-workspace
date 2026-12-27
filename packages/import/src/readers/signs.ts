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
  /** For a text with no place in the source: how many runs of covered math come before it (math.ts). */
  run?: number | undefined;
  sign?: Sign | undefined;
};

export type Sign = { kind: "link" | "highlight" | "hidden"; start: number; end: number; used: boolean; embed: boolean; raw: string };
export type Range = { start: number; end: number };

const LINK = /!?\[\[([^[\]\r\n]{1,1000})\]\]/g;
/** Scripts written without spaces between words, where a sign can touch a letter. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;
const isWord = (c: string) => c !== "" && /[\p{L}\p{N}_]/u.test(c) && !UNSPACED.test(c);
const isSpace = (c: string) => c === "" || /\s/.test(c);

/** Whether the character at `at` is escaped: an odd number of backslashes right before it. */
export function escaped(text: string, at: number): boolean {
  let n = 0;
  while (at - n > 0 && text.charCodeAt(at - n - 1) === 92) n++;
  return n % 2 === 1;
}

/** Places where exactly two of `sign` stand together. */
export function pairs(text: string, sign: string): number[] {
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
export function blankLines(text: string): number[] {
  const out: number[] = [];
  for (const m of text.matchAll(/\n[ \t>]*(?=\r?\n)/g)) out.push(m.index);
  return out;
}

/** A line's signs for quotes, lists, to-dos and headings: what can stand before its words. */
const PREFIX = /^[ \t>]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*(?:\[[ xX]\][ \t]+|#{1,6}[ \t]+)?$/;
export function startsLine(text: string, at: number): boolean {
  // A look back of a fixed length, so one long line full of signs stays quick.
  const before = text.slice(Math.max(0, at - 200), at);
  const line = before.lastIndexOf("\n");
  return (line !== -1 || at <= 200) && PREFIX.test(before.slice(line + 1));
}
export const endsLine = (text: string, at: number): boolean => /^[ \t]*(?:\r?\n|$)/.test(text.slice(at, at + 200));

/**
 * What tells a hidden note's `%%` from a percentage (`50%%`), a format (`%%s`) or a batch file's variable (`%%i`).
 * Hiding text people can see is the worst mistake here, so a note is left out only where it is surely one; anything
 * that may be one is kept and reported.
 */
const afterNumber = (text: string, at: number): boolean => /(?:^|[\s(])[\d.,]*\d ?$/.test(text.slice(Math.max(0, at - 24), at));
const isFormat = (text: string, at: number): boolean => /^(?!a )[a-z0-9](?![\p{L}\p{N}_])/u.test(text.slice(at + 2, at + 5));
/** A note starts with a word, a link, emphasis, a mention, a tag or an emoji. Quotation marks, `~`, `(` and `{` follow a `%%` in code. */
const noteOpens = (text: string, at: number): boolean => !isWord(text.charAt(at - 1)) && /^[\p{L}\p{N}\p{So}[*_#@]/u.test(text.slice(at + 2, at + 4)) && !isFormat(text, at);
const noteCloses = (text: string, at: number): boolean => !isSpace(text.charAt(at - 1)) && !isWord(text.charAt(at + 2)) && !/["'~({<]/.test(text.charAt(at + 2)) && !afterNumber(text, at);
/** `"=="` and `(==)`: the sign itself is what's written about. */
const isNamed = (text: string, at: number): boolean => ['""', "''", "()", "[]", "``"].includes(text.charAt(at - 1) + text.charAt(at + 2));

/**
 * What tells a highlight's `==` from a comparison: `x[0]=="a"` has something it compares on its left. A quotation mark
 * can be either, so what's beyond it decides.
 */
function highlightOpens(text: string, at: number): boolean {
  if (isNamed(text, at)) return false;
  let before = text.charAt(at - 1);
  if (before === '"' || before === "'") before = text.charAt(at - 2);
  return !isSpace(text.charAt(at + 2)) && (isSpace(before) || UNSPACED.test(before) || /[\p{Ps}\p{Pi}\p{Pd}\p{So}<>*_~|/\ude00-\udfff]/u.test(before));
}
function highlightCloses(text: string, at: number): boolean {
  if (isNamed(text, at)) return false;
  let after = text.charAt(at + 2);
  if (after === '"' || after === "'") after = text.charAt(at + 3);
  return !isSpace(text.charAt(at - 1)) && !isWord(after) && !/["'\p{Ps}]/u.test(after.replace("[", ""));
}

type Opening = { at: number; tight: boolean; line: boolean };

/** Highlights and hidden notes: an opening pair and the very next one, when that closes it, within one paragraph. */
function between(text: string, kind: "highlight" | "hidden", skip: (at: number) => boolean): Sign[] {
  const out: Sign[] = [];
  const blanks = blankLines(text);
  let blank = 0;
  let open: Opening | null = null;
  for (const at of pairs(text, kind === "highlight" ? "=" : "%")) {
    if (skip(at)) continue;
    while (blank < blanks.length && blanks[blank]! < at) if (blanks[blank++]! > (open?.at ?? 0)) open = null;
    const now = open as Opening | null;
    open = null;
    if (now !== null && at > now.at + 2) {
      const inner = text.slice(now.at + 2, at);
      const closes =
        kind === "highlight"
          ? highlightCloses(text, at) && !/&&|\|\|/.test(inner)
          : (now.tight && noteCloses(text, at)) ||
            // A note with its line to itself. Over several lines, "50%%" at the end of one may be a percentage.
            (now.line && endsLine(text, at + 2) && (!inner.includes("\n") || !afterNumber(text, at)));
      if (closes) {
        out.push({ kind, start: now.at, end: at + 2, used: false, embed: false, raw: "" });
        continue;
      }
    }
    if (kind === "highlight") open = highlightOpens(text, at) ? { at, tight: true, line: false } : null;
    else {
      const tight = noteOpens(text, at);
      const line = startsLine(text, at) && !endsLine(text, at + 2) && !isFormat(text, at);
      if (tight || line) open = { at, tight, line };
    }
  }
  return out;
}

/** What a character reference such as `&amp;` stands for, as the parser reads it; itself when it's none, null when not known. */
export type Decode = (reference: string) => string | null;

/**
 * Where each source offset in `cuts` falls in a text node's value. The two differ by escapes, character references,
 * and the spaces and quote signs the parser takes off around line ends. Null when they can't be matched up, and
 * nothing is then cut.
 */
export function cutPlaces(source: string, start: number, value: string, cuts: readonly number[], decode: Decode): number[] | null {
  const out: number[] = [];
  let s = start;
  let v = 0;
  /** Where a run of spaces already found not to end its line stops: each is looked at once. */
  let spaces = start;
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
        const reference = /^&(?:#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,30});/.exec(source.slice(s, s + 40))?.[0];
        const decoded = reference === undefined ? undefined : decode(reference);
        if (decoded === null) return null;
        if (reference !== undefined && decoded !== undefined && value.startsWith(decoded, v)) {
          s += reference.length;
          v += decoded.length;
          continue;
        }
      }
      if ((c === " " || c === "\t") && s >= spaces) {
        // Spaces before a line end aren't in the value.
        spaces = s;
        while (/[ \t]/.test(source.charAt(spaces))) spaces++;
        if (/[\r\n]/.test(source.charAt(spaces))) {
          s = spaces;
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

const CODE = new Set(["code", "inlineCode", "yaml", "definition", "image", "imageReference"]);
const VERBATIM = /<(pre|code|kbd|samp|textarea|script|style)\b/i;
/** Where no sign is one: code, web addresses, and what a link points to. Sorted, and none overlaps another. */
export function skipRanges(root: SignNode, source: string): Range[] {
  const found: Range[] = [];
  const stack: SignNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const at = offsets(node);
    if (at !== null) {
      if (CODE.has(node.type) || (node.type === "html" && VERBATIM.test(node.value ?? ""))) found.push(at);
      // `<https://…>` whole; of `[words](address)`, all after the words.
      else if (node.type === "link") found.push(source.charAt(at.start) === "[" ? { start: offsets(node.children?.at(-1) ?? node)?.end ?? at.start, end: at.end } : at);
    }
    // `<code>` and what follows it, up to `</code>`, are siblings.
    let open: { tag: string; start: number } | null = null;
    for (const child of node.children ?? []) {
      const place = child.type === "html" ? offsets(child) : null;
      if (place !== null && open === null) {
        const tag = VERBATIM.exec(child.value ?? "")?.[1]?.toLowerCase();
        if (tag !== undefined) open = { tag, start: place.start };
      } else if (place !== null && open !== null && (child.value ?? "").toLowerCase().startsWith(`</${open.tag}`)) {
        found.push({ start: open.start, end: place.end });
        open = null;
      }
    }
    if (node.children) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  for (const m of source.matchAll(/(?:https?:\/\/|www\.)[^\s<>]+/gi)) found.push({ start: m.index, end: m.index + m[0].length });
  return merged(found);
}

/** Ranges sorted, with those that overlap made one, as `inside` needs them. */
export function merged(ranges: Range[]): Range[] {
  const out: Range[] = [];
  for (const range of ranges.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = out.at(-1);
    if (last !== undefined && range.start < last.end) last.end = Math.max(last.end, range.end);
    else if (range.end > range.start) out.push({ ...range });
  }
  return out;
}

/** Whether an offset is in one of the sorted ranges. */
export function inside(ranges: readonly Range[], at: number): boolean {
  let low = 0;
  let high = ranges.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (ranges[mid]!.start <= at) low = mid + 1;
    else high = mid;
  }
  return low > 0 && at < ranges[low - 1]!.end;
}

/** How deep in quotes a line is. */
export const quoted = (line: string): number => /^[ \t>]*/.exec(line)![0].replace(/[^>]/g, "").length;

/**
 * Notes that start on a line holding only `%%`, and end with the next such line or a line's last words (`… %%`). They
 * are blanked out with every line kept, so the parser never sees them and the places of everything else stay. Null
 * when there are none; `at` has each note's line.
 *
 * A `%%` with no partner makes every later one doubtful: the next could close it or open another, and guessing wrong
 * would hide what's between two notes. From there on nothing is taken out.
 */
export function withoutHiddenBlocks(text: string, root: SignNode): { text: string; at: number[] } | null {
  if (!/^[ \t>\-*+\d.)]*%%[ \t]*\r?$/m.test(text)) return null;
  const skip = skipRanges(root, text);
  const blanks = blankLines(text);
  const blocks: Range[] = [];
  let block: number | null = null;
  /** A sign with words on its line, waiting for its partner. */
  let waiting: { at: number; starts: boolean } | null = null;
  let b = 0;
  const lineAt = (at: number) => text.slice(text.lastIndexOf("\n", at - 1) + 1, at);
  /** A note in a quote ends in it: each of its lines is as deep, or deeper. */
  const together = (from: number, to: number): boolean => {
    const depth = quoted(lineAt(from));
    const lines = text.slice(from, to).split("\n").slice(1);
    return depth === 0 ? quoted(lineAt(to)) === 0 : lines.every((l) => quoted(l) >= depth);
  };
  for (const at of pairs(text, "%")) {
    if (inside(skip, at)) continue;
    let crossed = false;
    while (b < blanks.length && blanks[b]! < at) if (blanks[b++]! > (waiting?.at ?? at)) crossed = true;
    if (waiting !== null && crossed) {
      if (waiting.starts) break;
      waiting = null;
    }
    const starts = startsLine(text, at);
    const ends = endsLine(text, at + 2);
    if (block !== null) {
      if (starts && !ends) break;
      if (!ends || (!starts && !isSpace(text.charAt(at - 1)))) continue;
      if (!starts && afterNumber(text, at)) break;
      if (!together(block, at)) break;
      blocks.push({ start: block, end: at + 2 });
      block = null;
    } else if (starts && ends) {
      // It ends the note a line of its paragraph began (`%% words`), or begins a block.
      if (waiting === null) block = at;
      else if (waiting.starts) waiting = null;
      else break;
    } else if (afterNumber(text, at) || isFormat(text, at)) continue;
    else if (waiting === null) waiting = { at, starts };
    else if (starts) break;
    else waiting = null;
  }
  if (blocks.length === 0) return null;
  const parts: string[] = [];
  const at: number[] = [];
  let from = 0;
  let row = 1;
  let counted = 0;
  for (const { start, end } of blocks) {
    for (; counted < start; counted++) if (text.charCodeAt(counted) === 10) row++;
    at.push(row);
    const inQuote = quoted(lineAt(start)) > 0;
    const hidden = text.slice(start, end).split("\n").map((l, i) => {
      const keep = i > 0 && inQuote ? /^[ \t>]*/.exec(l)![0] : "";
      return keep + l.slice(keep.length).replace(/[^\r]/g, " ");
    });
    parts.push(text.slice(from, start), hidden.join("\n"));
    from = end;
  }
  parts.push(text.slice(from));
  return { text: parts.join(""), at };
}

export class Signs {
  private readonly source: string;
  private readonly decode: Decode;
  private readonly math: readonly Range[];
  /** Where no sign is one. */
  private readonly skipped: Range[];
  /** Every sign, by where it starts. */
  private readonly signs: Sign[];
  /** Where notes were left out: nothing in them is named in the report. */
  private readonly left: Range[] = [];
  private lineStarts: number[] | null = null;

  /** `math`: where math that was covered is (math.ts), which only the report needs. */
  constructor(source: string, root: SignNode, decode: Decode, math: readonly Range[] = []) {
    this.source = source;
    this.math = math;
    this.decode = decode;
    this.skipped = skipRanges(root, source);
    const skip = (at: number) => inside(this.skipped, at);
    const links: Sign[] = [];
    for (const m of source.matchAll(LINK)) {
      let start = m.index;
      if (skip(start) || m[1]!.trim() === "") continue;
      let embed = m[0].startsWith("!");
      if (escaped(source, start)) {
        // `\![[Name]]` is an exclamation mark, then a link; `\[[Name]]` is no link.
        if (!embed) continue;
        start++;
        embed = false;
      }
      links.push({ kind: "link", start, end: m.index + m[0].length, used: false, embed, raw: m[1]! });
    }
    this.signs = [...links, ...between(source, "highlight", skip), ...between(source, "hidden", skip)].sort((a, b) => a.start - b.start || b.end - a.end);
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
    /** Whether a sign is wholly inside one of these nodes: that node's own children are for it. */
    const within = (sign: Sign): boolean => {
      let a = 0;
      let z = nodes.length;
      while (a < z) {
        const mid = (a + z) >> 1;
        if ((places[mid]?.end ?? -1) <= sign.start) a = mid + 1;
        else z = mid;
      }
      return nodes[a]?.type !== "text" && (places[a]?.start ?? Infinity) <= sign.start && sign.end <= places[a]!.end;
    };
    const here: Sign[] = [];
    for (let i = this.firstFrom(low); i < this.signs.length && this.signs[i]!.start < high; i++) {
      const sign = this.signs[i]!;
      if (!sign.used && sign.end <= high && !within(sign)) here.push(sign);
    }
    // A sign that can't be cut out here gives way to those inside it, a few times over at most.
    let left = here;
    for (let time = 0; time < 5 && left.length > 0; time++) {
      const chosen: Sign[] = [];
      for (const sign of left) if (sign.start >= (chosen.at(-1)?.end ?? 0)) chosen.push(sign);
      const { out, failed } = this.cut(nodes, places, chosen);
      if (time === 4 || failed.length === 0 || chosen.length === left.length) {
        for (const sign of chosen) {
          if (failed.includes(sign)) continue;
          sign.used = true;
          if (sign.kind === "hidden") this.left.push(sign);
        }
        return failed.length === chosen.length ? (nodes as N[]) : (out as N[]);
      }
      const no = new Set(failed);
      left = left.filter((sign) => !no.has(sign));
    }
    return nodes as N[];
  }

  /** The nodes with these signs as nodes of their own, and the signs that couldn't be. */
  private cut(nodes: readonly SignNode[], places: readonly (Range | null)[], chosen: readonly Sign[]): { out: SignNode[]; failed: Sign[] } {
    const failed: Sign[] = [];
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
      if (first?.start !== sign.start || last?.end !== sign.end) {
        failed.push(sign);
        continue;
      }
      let children = covered;
      if (sign.kind === "highlight") {
        // Its own signs go; both are pieces of their own only when both were cut from text.
        const [opening, closing] = [covered[0]!, covered.at(-1)!];
        if (covered.length < 3 || opening.value !== "==" || closing.value !== "==") {
          failed.push(sign);
          continue;
        }
        children = covered.slice(1, -1);
      } else if (sign.kind === "link") {
        children = covered.map((n) => ({ ...n, cut: true }));
      }
      out.push({ type: `sign:${sign.kind}`, sign, children, position: { start: { line: this.lineOf(sign.start), offset: sign.start }, end: { offset: sign.end } } });
      p = end + 1;
    }
    out.push(...pieces.slice(p));
    return { out: out.map((n) => ({ ...n, cut: true })), failed };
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
    const { source } = this;
    this.left.sort((a, b) => a.start - b.start);
    const kept = (at: number) => !inside(this.skipped, at) && !inside(this.left, at);
    for (const sign of this.signs) {
      if (sign.used || inside(this.left, sign.start)) continue;
      const line = this.lineOf(sign.start);
      // `[[1]](address)` and `[[1]][name]` are ordinary links whose words have brackets.
      if (sign.kind === "link" && !/[([]/.test(source.charAt(sign.end))) report.add("link", "approximate", { reason: because("bracket-link-not-read"), line, preserved: `[[${sign.raw}]]` });
      if (sign.kind === "highlight") report.add("mark", "approximate", { reason: because("highlight-kept"), line });
    }
    for (const at of this.doubtfulNotes(pairs(source, "%").filter(kept))) report.add("hidden-note", "approximate", { reason: because("hidden-note-kept"), line: this.lineOf(at) });
    for (const { start } of this.math) if (kept(start)) report.add("math", "approximate", { reason: because("math-kept"), line: this.lineOf(start) });
    const math = pairs(source, "$").filter((at) => kept(at) && !inside(this.math, at));
    for (let i = 0; i + 1 < math.length; i++) {
      const at = math[i]!;
      if (!startsLine(source, at) && (isSpace(source.charAt(at + 2)) || isWord(source.charAt(at - 1)))) continue;
      report.add("math", "approximate", { reason: because("math-kept"), line: this.lineOf(at) });
      i++;
    }
    for (const m of source.matchAll(/(?:^|[ \t])\^(?=[A-Za-z0-9-]*[A-Za-z])[A-Za-z0-9-]{3,64}[ \t]*$/gm)) if (kept(m.index + m[0].indexOf("^"))) report.add("block-label", "approximate", { reason: because("block-label-kept"), line: this.lineOf(m.index) });
  }

  /** Signs still in the text that may be a hidden note's, the first of each paragraph: people can read what's in it. */
  private doubtfulNotes(at: readonly number[]): number[] {
    const { source } = this;
    const out: number[] = [];
    const blanks = blankLines(source);
    let blank = 0;
    let loose: { at: number; plain: boolean } | null = null;
    let said = false;
    for (const p of at) {
      while (blank < blanks.length && blanks[blank]! < p) {
        blank++;
        loose = null;
        said = false;
      }
      if (said) continue;
      // Two may be a note's two ends, unless both are percentages or formats; one alone is only a sign.
      const plain = !afterNumber(source, p) && (!isFormat(source, p) || source.slice(p + 3, p + 5) === "%%");
      if ((plain && (startsLine(source, p) || noteOpens(source, p))) || (loose !== null && (plain || loose.plain))) {
        out.push(loose?.at ?? p);
        said = true;
      } else loose ??= { at: p, plain };
    }
    return out;
  }
}
