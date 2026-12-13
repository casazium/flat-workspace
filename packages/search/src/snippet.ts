import { marksIn, type Range, type Term } from "./words.ts";

/**
 * A page's text as the index keeps it, and the bit of it a result shows. Mentions of people and links to pages are kept
 * by id, between private-use characters, never by name: the device names them from what it holds, so a guest isn't told
 * the name of a person they can't see, and a renamed page reads right. They are never searched.
 */
export const MENTION_OPEN = "";
const MENTION_SEP = "";
const MENTION_CLOSE = "";
const MENTION = /([^-]*)([^-]*)/g;

/** How a mention of `kind` (`user`, `page`) with id `id` is kept in the text. */
export const mentionText = (kind: string, id: string): string => `${MENTION_OPEN}${strip(kind)}${MENTION_SEP}${strip(id)}${MENTION_CLOSE}`;

/** The private-use characters that delimit mentions, taken out of text that isn't one. */
export const strip = (text: string): string => text.replace(/[-]/g, "");

/** The text with every mention replaced by spaces of the same length, so it can be searched and its places still hold. */
export const blank = (text: string): string => text.replace(MENTION, (m) => " ".repeat(m.length));

/** A piece of a result's text: plain, matched, or a mention the device names. */
export type Segment = { readonly text: string; readonly mark?: true } | { readonly mention: { readonly kind: string; readonly id: string } };

/** About how long a result's text is, in UTF-16 units. */
export const SNIPPET_CHARS = 180;
const ELLIPSIS = "…";

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;
const SPACE = /\s/;

/**
 * The part of `text` around its first match, about `width` long, cut between words where it can, with every match
 * marked and an ellipsis where text was left out. The start of the text when nothing matches.
 */
export function snippet(text: string, terms: readonly Term[], width = SNIPPET_CHARS): Segment[] {
  const plain = blank(text);
  const marks = marksIn(plain, terms);
  const mentions: Range[] = [...text.matchAll(MENTION)].map((m) => [m.index, m.index + m[0].length]);
  const first = marks[0]?.[0] ?? 0;
  let start = Math.max(0, first - Math.floor(width / 3));
  let end = Math.min(text.length, start + width);
  if (end === text.length) start = Math.max(0, end - width);
  // Never inside a mention, nor between the halves of a character.
  for (const [s, e] of mentions) {
    if (start > s && start < e) start = s;
    if (end > s && end < e) end = e;
  }
  if (start > 0 && isLowSurrogate(text.charCodeAt(start))) start--;
  if (end < text.length && isLowSurrogate(text.charCodeAt(end))) end++;
  // Between words: forward to the next space at the start, back to the last one at the end, if one is near and the
  // first match stays in.
  if (start > 0 && !SPACE.test(text[start - 1]!)) {
    const space = text.slice(start, Math.min(first, start + 30)).search(SPACE);
    if (space >= 0) start += space + 1;
  }
  if (end < text.length && !SPACE.test(text[end]!)) {
    const lastMarkEnd = marks.filter(([s]) => s < end).at(-1)?.[1] ?? 0;
    const before = text.slice(Math.max(start, lastMarkEnd, end - 30), end);
    const space = before.search(/\s\S*$/);
    if (space >= 0) end = end - before.length + space;
  }
  const out: Segment[] = [];
  const push = (s: number, e: number, mark: boolean) => {
    if (e <= s) return;
    const piece = text.slice(s, e).replace(/\s+/g, " ");
    const last = out.at(-1);
    if (!mark && last !== undefined && "text" in last && last.mark === undefined) out[out.length - 1] = { text: last.text + piece };
    else out.push(mark ? { text: piece, mark: true } : { text: piece });
  };
  if (start > 0) out.push({ text: ELLIPSIS });
  const stops = [...marks.map(([s, e]) => ({ s, e, mention: false })), ...mentions.map(([s, e]) => ({ s, e, mention: true }))]
    .filter(({ s, e }) => e > start && s < end)
    .sort((a, b) => a.s - b.s);
  let at = start;
  for (const stop of stops) {
    const s = Math.max(stop.s, at);
    const e = Math.min(stop.e, end);
    if (e <= s) continue;
    push(at, s, false);
    if (stop.mention) {
      const [, kind = "", id = ""] = /([^]*)([^]*)/.exec(text.slice(stop.s, stop.e))!;
      out.push({ mention: { kind, id } });
    } else {
      push(s, e, true);
    }
    at = e;
  }
  push(at, end, false);
  if (end < text.length) out.push({ text: ELLIPSIS });
  // Joins an ellipsis to the text beside it.
  const joined: Segment[] = [];
  for (const seg of out) {
    const last = joined.at(-1);
    if (last !== undefined && "text" in seg && "text" in last && seg.mark === undefined && last.mark === undefined) joined[joined.length - 1] = { text: last.text + seg.text };
    else joined.push(seg);
  }
  return joined.filter((seg) => !("text" in seg) || seg.text !== "");
}
