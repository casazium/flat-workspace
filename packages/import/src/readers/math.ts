import { inside, merged, skipRanges, type Range, type SignNode } from "./signs.ts";

/**
 * Math in a page of Markdown (decision 0167): `$a*b*c$` in a line and `$$ … $$`. The parser knows nothing of it, so its
 * `*`, `_` and `\` would be read as formatting and lost. What's between the signs is covered, character for character,
 * before the page is parsed, and put back after, so a formula arrives as it was written.
 */

/** Characters no keyboard types, one of which stands in for math. A page that uses them all has its math read as before. */
const COVERS = ["\ue000", "\ue5a5", "\uf123", "\uf8d0"];
const MAX_INLINE = 1_000;
const LETTER_OR_DIGIT = /[\p{L}\p{N}_]/u;

export type CoveredMath = {
  /** The page with its math covered: every other character, and every place, is unchanged. */
  readonly text: string;
  /** Where each formula in a line starts, for the report. */
  readonly inline: readonly number[];
  /** A text's words with its math put back. */
  restore(node: SignNode): string;
  /** Notes where each text without a place of its own is, by the order they come in. */
  follow(root: SignNode): void;
};

/** `$5 or $6`, `$HOME`, `US$`: words and money. Math has a formula, its words in braces or after a `\`. */
function isProse(inner: string): boolean {
  const bare = inner.replace(/\{[^{}]*\}/g, " ").replace(/\\[A-Za-z]+/g, " ");
  return /\p{L}{2,}\s+\p{L}{2,}/u.test(bare) || (/^\d/.test(inner) && /\p{L}{2,}/u.test(bare));
}

const escaped = (text: string, at: number): boolean => {
  let n = 0;
  while (at - n > 0 && text.charAt(at - n - 1) === "\\") n++;
  return n % 2 === 1;
};

/** What's between the signs of each formula within one paragraph, heading or cell. */
function within(text: string, { start, end }: Range, skipped: (at: number) => boolean): { inner: Range; inline: boolean }[] {
  const out: { inner: Range; inline: boolean }[] = [];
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
      const words = text.slice(inner.start, inner.end);
      const closes =
        size === 2 ||
        (words.length <= MAX_INLINE && !/\s$/.test(words) && !LETTER_OR_DIGIT.test(text.charAt(after)) && !/[\r\n]/.test(words) && !isProse(words));
      if (closes && !words.includes("`")) {
        out.push({ inner, inline: size === 1 });
        open = null;
        continue;
      }
    }
    // A `$$` waits for its partner whatever single signs come between.
    if (open !== null && open.size === 2 && size === 1) continue;
    const before = text.charAt(at - 1);
    // "The $$ sign", "US$" and `**$**` are none. A `$$` with its line to itself was found above.
    const opens: boolean = after < end && !/[\s*_]/.test(text.charAt(after)) && (at === start || !LETTER_OR_DIGIT.test(before));
    open = opens ? { at, size } : null;
  }
  return out;
}

/** `$$` blocks: from one that starts its line to the next that ends its line, with no blank line between. */
function blocks(text: string, skipped: (at: number) => boolean): Range[] {
  const out: Range[] = [];
  for (const m of text.matchAll(/^[ \t>]*\$\$(?!\$)((?:(?!\$\$|```|\n[ \t>]*\r?\n)[^])+)\$\$[ \t]*\r?$/gm)) {
    const start = m.index + m[0].indexOf("$$") + 2;
    if (!skipped(start - 2) && !skipped(start + m[1]!.length)) out.push({ start, end: start + m[1]!.length });
  }
  return out;
}

const LEAVES = new Set(["paragraph", "heading", "tableCell"]);
/** Nodes whose text the reader takes from elsewhere than their words. */
const NAMED = new Set(["html", "footnoteReference", "linkReference"]);

/** A page's math, or null when it has none. */
export function coverMath(text: string, root: SignNode): CoveredMath | null {
  if (!text.includes("$")) return null;
  const cover = COVERS.find((c) => !text.includes(c));
  if (cover === undefined) return null;
  const leaves: Range[] = [];
  const named: Range[] = [];
  const stack: SignNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const start = node.position?.start.offset;
    const end = node.position?.end?.offset;
    if (start !== undefined && end !== undefined) {
      if (LEAVES.has(node.type)) leaves.push({ start, end });
      if (NAMED.has(node.type)) named.push({ start, end });
    }
    for (const child of node.children ?? []) stack.push(child);
  }
  for (const m of text.matchAll(/\[\[[^[\]\r\n]{1,1000}\]\]/g)) named.push({ start: m.index, end: m.index + m[0].length });
  const skips = merged([...skipRanges(root, text), ...named]);
  const skipped = (at: number) => inside(skips, at);
  const found: { inner: Range; inline: boolean }[] = blocks(text, skipped).map((inner) => ({ inner, inline: false }));
  const whole = merged(found.map(({ inner }) => ({ start: inner.start - 2, end: inner.end + 2 })));
  for (const leaf of leaves) found.push(...within(text, leaf, (at) => skipped(at) || inside(whole, at)));
  if (found.length === 0) return null;
  found.sort((a, b) => a.inner.start - b.inner.start);

  const parts: string[] = [];
  /** Each unbroken run of covered characters: a line's share of a formula. */
  const runs: Range[] = [];
  let from = 0;
  for (const { inner } of found) {
    parts.push(text.slice(from, inner.start));
    let at = inner.start;
    for (const [i, line] of text.slice(inner.start, inner.end).split("\n").entries()) {
      // Line ends, and the quote signs and spaces a line starts with, are the parser's to take off.
      const lead = i === 0 ? 0 : /^[ \t>]*/.exec(line)![0].length;
      const size = Math.max(0, line.replace(/\r$/, "").length - lead);
      if (size > 0) runs.push({ start: at + lead, end: at + lead + size });
      parts.push(line.slice(0, lead), cover.repeat(size), line.slice(lead + size));
      at += line.length + 1;
      if (at <= inner.end) parts.push("\n");
    }
    from = inner.end;
  }
  parts.push(text.slice(from));

  const covered = new RegExp(`${cover}+`, "g");
  const firstFrom = (offset: number) => {
    let low = 0;
    let high = runs.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (runs[mid]!.start < offset) low = mid + 1;
      else high = mid;
    }
    return low;
  };
  return {
    text: parts.join(""),
    inline: found.filter((f) => f.inline).map((f) => f.inner.start - 1),
    restore(node) {
      const value = node.value ?? "";
      if (!value.includes(cover)) return value;
      const offset = node.position?.start.offset;
      let next = offset === undefined ? (node.run ?? runs.length) : firstFrom(offset);
      return value.replace(covered, (run) => {
        const place = runs[next++];
        return place === undefined ? run : text.slice(place.start, place.end);
      });
    },
    follow(tree) {
      let seen = 0;
      const walk: SignNode[] = [tree];
      while (walk.length > 0) {
        const node = walk.pop()!;
        if (node.type === "text") {
          if (node.position === undefined) node.run = seen;
          seen += node.value?.match(covered)?.length ?? 0;
        }
        for (let i = (node.children?.length ?? 0) - 1; i >= 0; i--) walk.push(node.children![i]!);
      }
    },
  };
}
