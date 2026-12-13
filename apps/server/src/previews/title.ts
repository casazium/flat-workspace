import { defaultTreeAdapter, parse, type DefaultTreeAdapterMap } from "parse5";

/**
 * A fetched page's title (M1b PR 3, decision 0074): the page's own `og:title`, else its `<title>`, as plain text of at
 * most MAX_TITLE characters. parse5 reads the HTML as a browser would and runs nothing in it.
 */

/** The most a title keeps, in code points, cut between whole characters as a reader sees them. */
export const MAX_TITLE = 200;

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

// Control characters, those that change the direction text runs in (which could make a title read as another), and
// letters that only ever show as blank space: each becomes a space.
const SPACES = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029\u115F\u1160\u3164\uFFA0\u2800]/gu;
// Other invisible characters go without a trace: format characters (soft hyphens, zero-width spaces, the tag
// characters that can hide text), private-use characters and noncharacters. The joiner inside an emoji (U+200D) stays.
const HIDDEN = /[[\p{Cf}\p{Co}\uFDD0-\uFDEF\uFFFE\uFFFF\u{1FFFE}\u{1FFFF}]--[\u200D]]/gv;

/** Plain text fit for a card: well-formed, without control or direction characters, spaces collapsed, cut short. */
export function cleanTitle(text: string): string | null {
  const plain = text.toWellFormed().replace(SPACES, " ").replace(HIDDEN, "").replace(/\s+/gu, " ").trim();
  if (plain === "" || !/[\p{L}\p{N}\p{P}\p{S}]/u.test(plain)) return null;
  let kept = "";
  let count = 0;
  for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(plain)) {
    const size = [...segment].length;
    if (count + size > MAX_TITLE) break;
    kept += segment;
    count += size;
  }
  return kept.trim() || null;
}

const attr = (element: Element, name: string): string | null => element.attrs.find((a) => a.name === name)?.value ?? null;

/** A node's text, read without recursion: a page may nest far deeper than the call stack goes. */
function textOf(node: Node): string {
  let text = "";
  const stack: Node[] = [node];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (defaultTreeAdapter.isTextNode(next)) text += next.value;
    else if ("childNodes" in next) for (let i = next.childNodes.length - 1; i >= 0; i--) stack.push(next.childNodes[i]!);
  }
  return text;
}

/** The title a page gives itself, or null. */
export function titleOf(html: string): string | null {
  const document = parse(html);
  let og: string | null = null;
  let title: string | null = null;
  // In document order, without recursion: a page may nest far deeper than the call stack goes.
  const stack: Node[] = [document];
  while (stack.length > 0 && og === null) {
    const node = stack.pop()!;
    if (defaultTreeAdapter.isElementNode(node)) {
      if (node.tagName === "meta" && (attr(node, "property") ?? attr(node, "name"))?.toLowerCase() === "og:title") {
        const content = cleanTitle(attr(node, "content") ?? "");
        if (content !== null) og = content;
      } else if (node.tagName === "title" && title === null && node.namespaceURI === "http://www.w3.org/1999/xhtml") {
        title = cleanTitle(textOf(node));
      }
      // An SVG's own <title> names the picture, not the page.
      if (node.tagName === "svg") continue;
    }
    // A <template>'s content is apart from its children, so a title written in one isn't read.
    if ("childNodes" in node) for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push(node.childNodes[i]!);
  }
  return og ?? title;
}

/** The character set a response names in its type, or in the first 1,024 bytes of the page; UTF-8 when it names none. */
export function charsetOf(contentType: string | undefined, head: Uint8Array): string {
  const declared = /;\s*charset\s*=\s*"?([\w.:-]+)"?/i.exec(contentType ?? "")?.[1];
  const sniffed = declared ?? /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(new TextDecoder("latin1").decode(head.subarray(0, 1024)))?.[1];
  if (sniffed === undefined) return "utf-8";
  try {
    return new TextDecoder(sniffed).encoding;
  } catch {
    return "utf-8";
  }
}

/** A page's bytes as text, in the character set it says it uses. */
export function decode(bytes: Uint8Array, contentType: string | undefined): string {
  return new TextDecoder(charsetOf(contentType, bytes)).decode(bytes);
}
