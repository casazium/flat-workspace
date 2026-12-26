import { Schema, type DOMOutputSpec, type Node as PMNode, type NodeSpec, type TagParseRule } from "prosemirror-model";
import { isSafeUrl, isWebUrl } from "./url.ts";

/**
 * Our document format (CLAUDE.md: "The document format is ours, not the editor's").
 * Page bodies are stored as Yjs documents holding this ProseMirror schema. No editor's own JSON is ever stored.
 *
 * Every block node carries an `id` attribute so comments can anchor to blocks outside the Yjs document.
 * The editor assigns ids; `null` means "not assigned yet".
 */

type El = { getAttribute(name: string): string | null };
const attr = (dom: unknown, name: string): string | null => (dom as El).getAttribute(name);

const blockId = { id: { default: null as string | null } };
const withId = (node: PMNode, extra: Record<string, string> = {}): Record<string, string> =>
  node.attrs["id"] ? { "data-id": String(node.attrs["id"]), ...extra } : extra;
/** An attribute that says something: a blank one counts as none, as parseDoc refuses it. */
const said = (dom: unknown, name: string): string | null => {
  const value = attr(dom, name);
  return value === null || value.trim() === "" ? null : value;
};
const idFrom = (dom: unknown) => ({ id: said(dom, "data-id") });
/** A size or width as we write it: digits only, and nothing for one too large to count. */
const countFrom = (dom: unknown, name: string): number | null => {
  const raw = attr(dom, name);
  return raw !== null && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
};
/** Attributes to write, without those that say nothing. */
const written = (attrs: Record<string, unknown>): Record<string, string> =>
  Object.fromEntries(Object.entries(attrs).filter(([, v]) => v !== null && v !== undefined && v !== "").map(([name, v]) => [name, String(v)]));

/** Heading levels the MVP supports. */
export const HEADING_LEVELS = [1, 2, 3] as const;

/** Largest ordered-list start we store; parseDoc enforces the same bound. */
export const MAX_LIST_START = 1_000_000;

/**
 * Plain decimal digits only: "0x10", "1e3", "+2", " 3 " and "2.0" (all of which Number() accepts) fall back to 1.
 * Digit strings are clamped to [1, MAX_LIST_START], so "0" becomes 1 and a 20-digit start becomes the cap.
 */
const parseListStart = (raw: string | null): number => {
  if (raw === null || !/^\d+$/.test(raw)) return 1;
  return Math.min(Math.max(Number(raw), 1), MAX_LIST_START);
};

/** How a table column's cells are aligned, when the source said. */
export const TABLE_ALIGNS = ["left", "center", "right"] as const;
export type TableAlign = (typeof TABLE_ALIGNS)[number];
const alignFrom = (dom: unknown): TableAlign | null => {
  const value = attr(dom, "data-align");
  return (TABLE_ALIGNS as readonly (string | null)[]).includes(value) ? (value as TableAlign) : null;
};

const nodes: Record<string, NodeSpec> = {
  doc: { content: "block+" },

  paragraph: {
    group: "block",
    content: "inline*",
    attrs: blockId,
    parseDOM: [{ tag: "p", getAttrs: idFrom }],
    toDOM: (node): DOMOutputSpec => ["p", withId(node), 0],
  },

  heading: {
    group: "block",
    content: "inline*",
    defining: true,
    attrs: { ...blockId, level: { default: 1 } },
    parseDOM: HEADING_LEVELS.map(
      (level): TagParseRule => ({ tag: `h${level}`, getAttrs: (dom) => ({ ...idFrom(dom), level }) }),
    ),
    toDOM: (node): DOMOutputSpec => [`h${node.attrs["level"]}`, withId(node), 0],
  },

  bulletList: {
    group: "block",
    content: "listItem+",
    attrs: blockId,
    parseDOM: [{ tag: "ul", getAttrs: idFrom }],
    toDOM: (node): DOMOutputSpec => ["ul", withId(node), 0],
  },

  orderedList: {
    group: "block",
    content: "listItem+",
    attrs: { ...blockId, start: { default: 1 } },
    parseDOM: [
      {
        tag: "ol",
        getAttrs: (dom) => ({ ...idFrom(dom), start: parseListStart(attr(dom, "start")) }),
      },
    ],
    toDOM: (node): DOMOutputSpec => {
      const start = node.attrs["start"] as number;
      return ["ol", withId(node, start === 1 ? {} : { start: String(start) }), 0];
    },
  },

  listItem: {
    content: "paragraph block*",
    defining: true,
    attrs: blockId,
    parseDOM: [{ tag: "li", getAttrs: idFrom }],
    toDOM: (node): DOMOutputSpec => ["li", withId(node), 0],
  },

  todo: {
    group: "block",
    content: "paragraph block*",
    defining: true,
    attrs: { ...blockId, checked: { default: false } },
    parseDOM: [
      { tag: "div[data-type=todo]", getAttrs: (dom) => ({ ...idFrom(dom), checked: attr(dom, "data-checked") === "true" }) },
    ],
    toDOM: (node): DOMOutputSpec => [
      "div",
      withId(node, { "data-type": "todo", "data-checked": String(node.attrs["checked"] === true) }),
      0,
    ],
  },

  toggle: {
    group: "block",
    content: "paragraph block*",
    defining: true,
    attrs: blockId,
    parseDOM: [{ tag: "details", getAttrs: idFrom }],
    toDOM: (node): DOMOutputSpec => ["details", withId(node), 0],
  },

  quote: {
    group: "block",
    content: "block+",
    defining: true,
    attrs: blockId,
    parseDOM: [{ tag: "blockquote", getAttrs: idFrom }],
    toDOM: (node): DOMOutputSpec => ["blockquote", withId(node), 0],
  },

  code: {
    group: "block",
    content: "text*",
    marks: "",
    code: true,
    defining: true,
    attrs: { ...blockId, language: { default: null as string | null } },
    parseDOM: [
      { tag: "pre", preserveWhitespace: "full", getAttrs: (dom) => ({ ...idFrom(dom), language: attr(dom, "data-language") }) },
    ],
    toDOM: (node): DOMOutputSpec => {
      const language = node.attrs["language"] as string | null;
      return ["pre", withId(node, language ? { "data-language": language } : {}), ["code", 0]];
    },
  },

  callout: {
    group: "block",
    content: "block+",
    defining: true,
    attrs: { ...blockId, icon: { default: null as string | null } },
    parseDOM: [{ tag: "aside", getAttrs: (dom) => ({ ...idFrom(dom), icon: attr(dom, "data-icon") }) }],
    toDOM: (node): DOMOutputSpec => {
      const icon = node.attrs["icon"] as string | null;
      return ["aside", withId(node, icon ? { "data-icon": icon } : {}), 0];
    },
  },

  divider: {
    group: "block",
    attrs: blockId,
    parseDOM: [{ tag: "hr", getAttrs: idFrom }],
    toDOM: (node): DOMOutputSpec => ["hr", withId(node)],
  },

  // An image is an uploaded attachment (M4 PR 1) or an http or https URL: exactly one of the two.
  // A URL image loads with no referrer, so the host never learns which page showed it.
  image: {
    group: "block",
    atom: true,
    attrs: { ...blockId, attachmentId: { default: null as string | null }, url: { default: null as string | null }, alt: { default: "" }, width: { default: null as number | null } },
    // Read back when a block is cut or copied and pasted (decision 0160). One that parseDoc would refuse isn't read.
    parseDOM: [
      {
        tag: "figure[data-type=image]",
        getAttrs: (dom) => {
          const url = attr(dom, "data-url");
          const attachmentId = url === null ? said(dom, "data-attachment") : null;
          if (url === null ? attachmentId === null : !isWebUrl(url)) return false;
          return { ...idFrom(dom), attachmentId, url, alt: attr(dom, "data-alt") ?? "", width: countFrom(dom, "data-width") };
        },
      },
    ],
    toDOM: (node): DOMOutputSpec => {
      const url = node.attrs["url"] as string | null;
      const about = written({ "data-attachment": url === null ? node.attrs["attachmentId"] : null, "data-url": url, "data-alt": node.attrs["alt"], "data-width": node.attrs["width"] });
      if (url === null) return ["figure", withId(node, { "data-type": "image", ...about })];
      const img: Record<string, string> = { src: url, alt: String(node.attrs["alt"]), referrerpolicy: "no-referrer", loading: "lazy", decoding: "async" };
      if (node.attrs["width"] !== null) img["width"] = String(node.attrs["width"]);
      return ["figure", withId(node, { "data-type": "image", ...about }), ["img", img]];
    },
  },

  file: {
    group: "block",
    atom: true,
    attrs: { ...blockId, attachmentId: {}, name: {}, size: { default: null as number | null } },
    parseDOM: [
      {
        tag: "div[data-type=file]",
        getAttrs: (dom) => {
          const [attachmentId, name] = [said(dom, "data-attachment"), said(dom, "data-name")];
          return attachmentId === null || name === null ? false : { ...idFrom(dom), attachmentId, name, size: countFrom(dom, "data-size") };
        },
      },
    ],
    toDOM: (node): DOMOutputSpec => [
      "div",
      withId(node, { "data-type": "file", ...written({ "data-attachment": node.attrs["attachmentId"], "data-name": node.attrs["name"], "data-size": node.attrs["size"] }) }),
      String(node.attrs["name"]),
    ],
  },

  table: {
    group: "block",
    content: "tableRow+",
    isolating: true,
    attrs: blockId,
    parseDOM: [{ tag: "table", getAttrs: idFrom }],
    toDOM: (node): DOMOutputSpec => ["table", withId(node), ["tbody", 0]],
  },

  tableRow: {
    content: "tableCell+",
    parseDOM: [{ tag: "tr" }],
    toDOM: (): DOMOutputSpec => ["tr", 0],
  },

  // `align` is a column's alignment as an imported table had it (M4 PR 5): null, or left, center or right.
  tableCell: {
    content: "paragraph+",
    isolating: true,
    attrs: { header: { default: false }, align: { default: null as TableAlign | null } },
    parseDOM: [
      { tag: "td", getAttrs: (dom) => ({ header: false, align: alignFrom(dom) }) },
      { tag: "th", getAttrs: (dom) => ({ header: true, align: alignFrom(dom) }) },
    ],
    toDOM: (node): DOMOutputSpec => {
      const tag = node.attrs["header"] === true ? "th" : "td";
      const align = node.attrs["align"] as TableAlign | null;
      return align === null ? [tag, 0] : [tag, { "data-align": align, style: `text-align: ${align}` }, 0];
    },
  },

  pageLink: {
    group: "block",
    atom: true,
    attrs: { ...blockId, pageId: {} },
    parseDOM: [
      {
        tag: "div[data-type=page-link]",
        getAttrs: (dom) => {
          const pageId = said(dom, "data-page");
          return pageId === null ? false : { ...idFrom(dom), pageId };
        },
      },
    ],
    toDOM: (node): DOMOutputSpec => [
      "div",
      withId(node, { "data-type": "page-link", "data-page": String(node.attrs["pageId"]) }),
    ],
  },

  linkCard: {
    group: "block",
    atom: true,
    attrs: { ...blockId, url: {}, title: { default: null as string | null } },
    parseDOM: [
      {
        tag: "div[data-type=link-card]",
        getAttrs: (dom) => {
          const url = attr(dom, "data-url");
          return isSafeUrl(url) ? { ...idFrom(dom), url, title: attr(dom, "data-title") } : false;
        },
      },
    ],
    toDOM: (node): DOMOutputSpec => [
      "div",
      withId(node, { "data-type": "link-card", "data-url": String(node.attrs["url"]), ...written({ "data-title": node.attrs["title"] }) }),
    ],
  },

  text: { group: "inline" },

  mention: {
    group: "inline",
    inline: true,
    atom: true,
    attrs: { kind: {}, targetId: {} },
    parseDOM: [
      {
        tag: "span[data-type=mention]",
        getAttrs: (dom) => {
          const [kind, targetId] = [attr(dom, "data-kind"), said(dom, "data-target")];
          return targetId === null || !(MENTION_KINDS as readonly (string | null)[]).includes(kind) ? false : { kind, targetId };
        },
      },
    ],
    toDOM: (node): DOMOutputSpec => [
      "span",
      { "data-type": "mention", "data-kind": String(node.attrs["kind"]), "data-target": String(node.attrs["targetId"]) },
    ],
  },

  hardBreak: {
    group: "inline",
    inline: true,
    selectable: false,
    parseDOM: [{ tag: "br" }],
    toDOM: (): DOMOutputSpec => ["br"],
  },
};

export const schema = new Schema({
  nodes,
  marks: {
    bold: { parseDOM: [{ tag: "strong" }, { tag: "b" }], toDOM: () => ["strong", 0] },
    italic: { parseDOM: [{ tag: "em" }, { tag: "i" }], toDOM: () => ["em", 0] },
    underline: { parseDOM: [{ tag: "u" }], toDOM: () => ["u", 0] },
    strike: { parseDOM: [{ tag: "s" }, { tag: "del" }], toDOM: () => ["s", 0] },
    inlineCode: { parseDOM: [{ tag: "code" }], toDOM: () => ["code", 0] },
    link: {
      attrs: { href: {} },
      inclusive: false,
      // Pasted or imported HTML: keep the text but drop the link when the URL isn't http, https or mailto,
      // so a javascript: or data: link can never enter a document. parseDoc enforces the same for stored ones.
      parseDOM: [
        {
          tag: "a[href]",
          getAttrs: (dom) => {
            const href = attr(dom, "href");
            return isSafeUrl(href) ? { href } : false;
          },
        },
      ],
      toDOM: (mark) => ["a", { href: String(mark.attrs["href"]), rel: "noopener noreferrer nofollow" }, 0],
    },
  },
});

/** Mention targets in the MVP. */
export const MENTION_KINDS = ["user", "page", "date"] as const;
