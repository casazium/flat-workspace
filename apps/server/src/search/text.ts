import { decodeDoc, yDocToDoc } from "@workspace/editor";
import type { Property } from "@workspace/schema";
import { blank, indexWords, mentionText, strip } from "@workspace/search";

type PMNode = ReturnType<typeof yDocToDoc>;

/**
 * What of a page search reads (M1b PR 2; docs/design/m1b-workspace.md, "Search: the index"): its body block by block,
 * a row's text and web-address cells, and the words of all of it with its title, within Postgres's limits.
 */

/** A block of the body: the id of the nearest block around it that has one, and its text. */
export type Block = [id: string | null, text: string];
/** A searched cell of a row: its property and its text. */
export type Cell = [propertyId: string, text: string];

/** All text kept for one page, at most this many UTF-16 units; blocks past it are left out from the end. */
export const MAX_TEXT = 1_000_000;
/**
 * The words kept for one page, in bytes as Postgres counts them (each word's UTF-8 and a few bytes more). A tsvector
 * holds at most 1 MB; words past this are left out, the body's last.
 */
export const MAX_WORD_BYTES = 900_000;
const WORD_OVERHEAD = 8;

/**
 * Text Postgres takes as jsonb: no NUL, and no half of a surrogate pair, which becomes U+FFFD so places in the text keep
 * their length. Mentions' delimiters are ours alone.
 */
const clean = (text: string): string => strip(text).replaceAll("\u0000", "").toWellFormed();

const idOf = (node: PMNode): string | null => {
  const id: unknown = node.attrs["id"];
  return typeof id === "string" && id !== "" ? clean(id) || null : null;
};

/** A text block's text: its words, mentions by id, and the addresses its links go to, after it. */
function inlineText(node: PMNode): string {
  let text = "";
  const links: string[] = [];
  node.forEach((child) => {
    if (child.isText) {
      text += clean(child.text ?? "");
      for (const mark of child.marks) {
        const href: unknown = mark.attrs["href"];
        if (mark.type.name === "link" && typeof href === "string" && !links.includes(href)) links.push(href);
      }
    } else if (child.type.name === "mention") {
      text += mentionText(clean(String(child.attrs["kind"])), clean(String(child.attrs["targetId"])));
    } else {
      text += " ";
    }
  });
  for (const href of links) text += ` ${clean(href)}`;
  return text;
}

/** The text of a block that holds none of its own as text: a picture's caption, a file's name, a card's title and address. */
function leafText(node: PMNode): string | null {
  const a = node.attrs;
  switch (node.type.name) {
    case "image":
      return clean(String(a["alt"] ?? ""));
    case "file":
      return clean(String(a["name"] ?? ""));
    case "linkCard":
      return clean([a["title"], a["url"]].filter((v) => typeof v === "string" && v !== "").join(" "));
    case "pageLink":
      return mentionText("page", clean(String(a["pageId"])));
    default:
      return null;
  }
}

/**
 * The body's blocks with text, in order. Text blocks next to each other under one id (a table's cells) are one block.
 * Stops once MAX_TEXT is reached.
 */
export function blocksOf(doc: PMNode): Block[] {
  const out: Block[] = [];
  let total = 0;
  const add = (id: string | null, text: string) => {
    if (text.trim() === "" || total >= MAX_TEXT) return;
    const kept = text.slice(0, MAX_TEXT - total);
    total += kept.length;
    const last = out.at(-1);
    if (last !== undefined && last[0] === id && id !== null) last[1] += ` ${kept}`;
    else out.push([id, kept]);
  };
  const walk = (node: PMNode, near: string | null) => {
    const id = idOf(node) ?? near;
    if (node.isTextblock) return add(id, inlineText(node));
    const leaf = leafText(node);
    if (leaf !== null) return add(id, leaf);
    node.forEach((child) => walk(child, id));
  };
  doc.forEach((child) => walk(child, null));
  return out;
}

/** A body stored as Yjs updates, as its blocks. Throws if it can't be read. */
export function bodyBlocks(stored: readonly Uint8Array[]): Block[] {
  const ydoc = decodeDoc(...stored);
  try {
    return blocksOf(yDocToDoc(ydoc));
  } finally {
    ydoc.destroy();
  }
}

/** A row's text and web-address cells, for properties that aren't deleted, in the properties' order. */
export function cellsOf(properties: readonly Property[], cells: Readonly<Record<string, unknown>>): Cell[] {
  const out: Cell[] = [];
  for (const p of properties) {
    if (p.deletedAt !== null || (p.type !== "text" && p.type !== "url")) continue;
    const value = cells[p.id];
    if (typeof value === "string" && value.trim() !== "") out.push([p.id, clean(value)]);
  }
  return out;
}

/** The words of a page in their three weights, each word once, cut to MAX_WORD_BYTES: the body's go first. */
export function pageWords(title: string, cells: readonly Cell[], blocks: readonly Block[]): { title: string[]; cells: string[]; body: string[] } {
  const titleWords = indexWords(clean(title));
  const cellWords = new Set<string>();
  for (const [, text] of cells) indexWords(text, cellWords);
  const bodyWords = new Set<string>();
  for (const [, text] of blocks) indexWords(blank(text), bodyWords);
  let budget = MAX_WORD_BYTES;
  const take = (words: Iterable<string>, skip: ReadonlySet<string>[]): string[] => {
    const out: string[] = [];
    for (const w of words) {
      if (skip.some((s) => s.has(w))) continue;
      const size = Buffer.byteLength(w) + WORD_OVERHEAD;
      if (size > budget) break;
      budget -= size;
      out.push(w);
    }
    return out;
  };
  const t = take(titleWords, []);
  const c = take(cellWords, [titleWords]);
  const b = take(bodyWords, [titleWords, cellWords]);
  return { title: t, cells: c, body: b };
}

