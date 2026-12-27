import { blankLines, endsLine, escaped, inside, merged, pairs, quoted, skipRanges, type Range, type SignNode } from "./signs.ts";

/**
 * Math in a page of Markdown (decision 0167): `$a*b*c$` in a line and `$$ … $$`. The parser knows nothing of it, so its
 * `*`, `_` and `\` would be read as formatting and lost. What's between the signs is covered, character for character,
 * before the page is parsed, and put back after, so a formula arrives as it was written. A formula whose cover ends up
 * anywhere but in a text's words is left as it is read without this.
 */

/** Characters no keyboard types, one of which stands in for math. A page that uses them all has its math read as before. */
const COVERS = ["\ue000", "\ue5a5", "\uf123", "\uf8d0"];
const MAX_INLINE = 1_000;
const LETTER_OR_DIGIT = /[\p{L}\p{N}_]/u;
/** Words of scripts that put no spaces between them. */
const UNSPACED = /[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]{2}/u;
/** What signs.ts reads in a text, which it can only in one whose place is known. */
const SIGNS = /\[\[|%%|==|\^/;
/** Tries at covering a page, each without the formulas that went wrong in the last. */
const TRIES = 4;

/** `inner`: what's between its signs. */
type Formula = { inner: Range; size: number };
/** An unbroken run of covered characters: a line's share of a formula. `cell`: in a table, where `\|` is a `|`. */
type Run = Range & { formula: Formula; cell: boolean };
export type CoveredMath = {
  /** The page parsed with its math covered: every other character, and every place, is unchanged. */
  readonly text: string;
  readonly root: SignNode;
  /** Where each formula is, with its signs. */
  readonly places: readonly Range[];
  /** A text's words with its math put back. */
  restore(node: SignNode): string;
};

/**
 * Whether what's between two signs is more likely words, money or Markdown than a formula: `$5 or $10`, `$HOME`,
 * `**$5** to **$6**`. A formula has its words in braces or after a `\`. Taking prose for math would lose its links and
 * formatting, so anything that has them isn't math.
 */
function isProse(inner: string): boolean {
  if (/\[\[|%%|==|`|<\/?[a-z][^<>]*>|\S@\S|https?:|www\./i.test(inner)) return true;
  // `*50* - *40`, and `a *word* b`: formatting has its signs against its words and a space outside them.
  if (/[^\s^_{\\][*_]\s(?:.*\s)?[*_][^\s*_]/.test(inner) || /(?:^|[\s/(])([*_])[^\s*_](?:[^*_\r\n]*[^\s*_])?\1(?=$|[\s/).,;:!?])/.test(inner)) return true;
  const bare = inner.replace(/\{[^{}]*\}/g, " ").replace(/\\[A-Za-z]+/g, " ");
  return /\*\*|~~|__/.test(bare) || UNSPACED.test(bare) || /\p{L}{3,}[*_~]*\s+[*_~]*\p{L}{3,}/u.test(bare) || (/^\d/.test(inner) && /\p{L}{2,}/u.test(bare));
}

/** `skipped`: where no sign is one. `holds`: whether a link, a picture or a note's number starts or ends in a range. */
type Around = { skipped: (at: number) => boolean; holds: (range: Range) => boolean };

/** The formulas in one paragraph, heading or cell. */
function within(text: string, { start, end }: Range, { skipped, holds }: Around): Formula[] {
  const out: Formula[] = [];
  let open: { at: number; size: number } | null = null;
  for (let i = text.indexOf("$", start); i !== -1 && i < end; ) {
    let after = i;
    while (after < end && text.charAt(after) === "$") after++;
    const at = i;
    const size = after - i;
    i = text.indexOf("$", after);
    // In a formula, `\$` is a dollar too.
    if (size > 2 || skipped(at) || escaped(text, at)) continue;
    if (open !== null && open.size === size) {
      const inner = { start: open.at + size, end: at };
      const words = text.slice(inner.start, Math.min(inner.end, inner.start + MAX_INLINE + 1));
      if (words.length <= MAX_INLINE && !/[\r\n]/.test(words) && (size === 2 || (!/\s$/.test(words) && !LETTER_OR_DIGIT.test(text.charAt(after)))) && !isProse(words) && !holds(inner)) {
        out.push({ inner, size });
        open = null;
        continue;
      }
    }
    // A `$$` waits for its partner whatever single signs come between.
    if (open !== null && open.size === 2 && size === 1) continue;
    // "The $$ sign", "US$", "($)" and `**$**` are none.
    const opens: boolean = after < end && !/[\s*_)\]]/.test(text.charAt(after)) && (at === start || !LETTER_OR_DIGIT.test(text.charAt(at - 1)));
    open = opens ? { at, size } : null;
  }
  return out;
}

/** What a line starts with before its words: quotes' signs, then a list's marker. */
const LEAD = /^((?:[ \t]*>)*)([ \t]*)((?:[-+*]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?/;

/**
 * `$$` blocks: from one that starts its line to the very next, when that ends its line, with no blank line between.
 * After words, `$$` is often a price (`- Nopa $$`), so it starts none. Taken in order, so the end of one block and the
 * start of the next are never a block.
 */
function blocks(text: string, { skipped, holds }: Around): Formula[] {
  const out: Formula[] = [];
  const blanks = blankLines(text);
  let blank = 0;
  let open: number | null = null;
  const lineOf = (at: number) => text.lastIndexOf("\n", at - 1) + 1;
  for (const at of pairs(text, "$")) {
    if (skipped(at)) continue;
    while (blank < blanks.length && blanks[blank]! < at) if (blanks[blank++]! > (open ?? at)) open = null;
    const ends = endsLine(text, at + 2);
    const from = lineOf(at);
    const before = text.slice(from, at);
    const [lead, quotes, , marker] = LEAD.exec(before)!;
    const starts = lead.length === before.length;
    if (open !== null && ends) {
      const inner = { start: open + 2, end: at };
      const words = text.slice(inner.start, inner.end);
      const first = text.slice(lineOf(open), open);
      const top = LEAD.exec(first)!;
      // In a list's item, every line of a block is as far in as the item's words are.
      const kept = top[3] === undefined || words.split("\n").slice(1).concat(before).every((line) => /^[ \t]*/.exec(line.replace(/^(?:[ \t]*>)*/, ""))![0].length >= top[2]!.length + top[3]!.length || quoted(first) > 0);
      if (top[0].length === first.length && quoted(first) === quoted(quotes!) && (marker === undefined || from < open) && kept && words.trim() !== "" && !isProse(words) && !holds(inner)) {
        out.push({ inner, size: 2 });
        open = null;
        continue;
      }
      // `Area: $$`, a formula and `$$`: not covered, but a pair, so the next block isn't taken from its end.
      if (starts && top[0].length !== first.length) {
        open = null;
        continue;
      }
    }
    open = starts || ends ? at : null;
  }
  return out;
}

const placeOf = ({ inner, size }: Formula): Range => ({ start: inner.start - size, end: inner.end + size });
/** The first of `n` that passes, when those after it all do; `n` when none does. */
function firstAt(n: number, passes: (i: number) => boolean): number {
  let low = 0;
  let high = n;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (passes(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

/** Where the formulas in a parsed page are. */
function find(text: string, root: SignNode): { found: Formula[]; cells: Range[] } {
  const leaves: Range[] = [];
  const cells: Range[] = [];
  const named: Range[] = [];
  /** Where links, pictures and notes' numbers start, and where they end. */
  const held: number[] = [];
  const stack: SignNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const start = node.position?.start.offset;
    const end = node.position?.end?.offset;
    if (start !== undefined && end !== undefined) {
      if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") leaves.push({ start, end });
      if (node.type === "tableCell") cells.push({ start, end });
      // Text the reader takes from elsewhere than the words between.
      if (node.type === "html" || node.type === "footnoteReference") named.push({ start, end });
      if (/^(?:link|image|footnote)/.test(node.type)) held.push(start, end - 1);
      if (node.type === "linkReference") {
        // Of `[words][name]`, the name. `[words]` alone is its own name.
        const words = node.children?.at(-1)?.position?.end?.offset;
        named.push({ start: words !== undefined && /^\]\[[^\]]/.test(text.slice(words, words + 3)) ? words : start, end });
      }
    }
    for (const child of node.children ?? []) stack.push(child);
  }
  for (const m of text.matchAll(/\[\[[^[\]\r\n]{1,1000}\]\]/g)) named.push({ start: m.index, end: m.index + m[0].length });
  const skips = merged([...skipRanges(root, text), ...named]);
  const skipped = (at: number) => inside(skips, at);
  held.sort((a, b) => a - b);
  const holds = ({ start, end }: Range) => (held[firstAt(held.length, (i) => held[i]! >= start)] ?? Infinity) < end;
  const inCells = merged(cells);
  const found = blocks(text, { skipped: (at) => skipped(at) || inside(inCells, at), holds });
  const whole = merged(found.map(placeOf));
  for (const leaf of leaves) found.push(...within(text, leaf, { skipped: (at) => skipped(at) || inside(whole, at), holds }));
  return { found: found.sort((a, b) => a.inner.start - b.inner.start), cells: inCells };
}

/** The page with these formulas covered, and where each run of covered characters is. */
function coverAll(text: string, formulas: readonly Formula[], cells: readonly Range[], cover: string): { text: string; runs: Run[] } {
  const parts: string[] = [];
  const runs: Run[] = [];
  let from = 0;
  for (const formula of formulas) {
    const { start, end } = formula.inner;
    parts.push(text.slice(from, start));
    // The quote signs its lines start with are the quote's, as many as there are before the formula. Others are math.
    const lines = text.slice(start, end).split("\n");
    const deep = lines.length === 1 ? 0 : quoted(text.slice(text.lastIndexOf("\n", start - 1) + 1, start));
    const lead = new RegExp(`^(?:[ \\t]*>){0,${deep}}[ \\t]*`);
    let at = start;
    for (const [i, line] of lines.entries()) {
      if (i > 0) parts.push("\n");
      const before = i === 0 ? 0 : lead.exec(line)![0].length;
      const words = line.replace(/\r$/, "").slice(before);
      if (words !== "") runs.push({ start: at + before, end: at + before + words.length, formula, cell: inside(cells, start) });
      parts.push(line.slice(0, before), cover.repeat(words.length), line.slice(before + words.length));
      at += line.length + 1;
    }
    from = end;
  }
  parts.push(text.slice(from));
  return { text: parts.join(""), runs };
}

/** Where a parsed page keeps what was written, beside a text's words, in the order it was written. */
const FIELDS = ["value", "alt", "label", "url", "title", "lang", "meta"] as const;
type Fields = Partial<Record<(typeof FIELDS)[number], string | null>>;

/**
 * Follows the covered runs through a parsed page, noting for each text which run is its first. Every run must be in a
 * text's words, whole and once, in the order they were covered: returns the formulas for which that isn't so, or null
 * when it can't be told.
 */
function astray(root: SignNode, runs: readonly Run[], covered: RegExp): ReadonlySet<Formula> | null {
  const wrong = new Set<Formula>();
  let next = 0;
  /** Nodes to enter, and to leave: a link's address is written after its words. */
  const stack: { node: SignNode; leaving: boolean }[] = [{ node: root, leaving: false }];
  while (stack.length > 0) {
    const { node, leaving } = stack.pop()!;
    if (!leaving) {
      stack.push({ node, leaving: true });
      for (let i = (node.children?.length ?? 0) - 1; i >= 0; i--) stack.push({ node: node.children![i]!, leaving: false });
      continue;
    }
    const first = next;
    if (node.type === "text") node.run = next;
    for (const field of FIELDS) {
      for (const run of (node as Fields)[field]?.match(covered) ?? []) {
        const should = runs[next++];
        if (should === undefined) return null;
        const place = node.position?.start.offset;
        if (node.type !== "text" || run.length !== should.end - should.start || (place !== undefined && should.start < place)) wrong.add(should.formula);
      }
    }
    if (node.type === "text" && next > first && node.position === undefined && SIGNS.test(node.value ?? "")) for (const run of runs.slice(first, next)) wrong.add(run.formula);
  }
  for (; next < runs.length; next++) wrong.add(runs[next]!.formula);
  return wrong;
}

/** What a formula may change where it is: its own signs were read as these. */
const OWN = new Set(["text", "emphasis", "strong", "delete"]);
const keyOf = (node: SignNode) => `${node.type} ${node.position!.start.offset}`;

/** The formulas whose covers cost the page something outside them: a list's item, a heading, a table, a link. */
function costly(before: SignNode, after: SignNode, formulas: readonly Formula[]): ReadonlySet<Formula> {
  const left = new Set<string>();
  const each = (root: SignNode, visit: (node: SignNode) => void) => {
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.position?.start.offset !== undefined) visit(node);
      for (const child of node.children ?? []) stack.push(child);
    }
  };
  each(after, (node) => left.add(keyOf(node)));
  const wrong = new Set<Formula>();
  each(before, (node) => {
    if (OWN.has(node.type) || left.has(keyOf(node))) return;
    const start = node.position!.start.offset!;
    // The first formula to end after it starts: the one it starts in, if any does.
    const at = firstAt(formulas.length, (i) => placeOf(formulas[i]!).end > start);
    if (at < formulas.length && placeOf(formulas[at]!).start <= start && formulas[at]!.size === 2) return;
    wrong.add(formulas[Math.max(0, at < formulas.length && placeOf(formulas[at]!).start <= start ? at : at - 1)]!);
  });
  return wrong;
}

/** A page with its math covered, or null when it has none that can be. `parse` reads a page as `root` was read. */
export function coverMath(text: string, root: SignNode, parse: (text: string) => SignNode): CoveredMath | null {
  // Old files with only `\r` between lines have none that the parts here would find the lines of.
  if (!text.includes("$") || /\r(?!\n)/.test(text)) return null;
  const cover = COVERS.find((c) => !text.includes(c));
  if (cover === undefined) return null;
  const { found, cells } = find(text, root);
  const covered = new RegExp(`${cover}+`, "g");
  let formulas = found;
  for (let time = 0; time < TRIES && formulas.length > 0; time++) {
    const page = coverAll(text, formulas, cells, cover);
    const tree = parse(page.text);
    const wrong = astray(tree, page.runs, covered);
    if (wrong === null) return null;
    const cost = wrong.size > 0 ? wrong : costly(root, tree, formulas);
    if (cost.size > 0) {
      formulas = formulas.filter((f) => !cost.has(f));
      continue;
    }
    const { runs } = page;
    return {
      text: page.text,
      root: tree,
      places: formulas.map(placeOf),
      restore(node) {
        const offset = node.position?.start.offset;
        let next = offset === undefined ? node.run! : firstAt(runs.length, (i) => runs[i]!.start >= offset);
        return (node.value ?? "").replace(covered, () => {
          const { start, end, cell } = runs[next++]!;
          const words = text.slice(start, end);
          return cell ? words.replaceAll("\\|", "|") : words;
        });
      },
    };
  }
  return null;
}
