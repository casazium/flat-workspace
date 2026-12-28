import type { Mark, Node as PMNode } from "prosemirror-model";

/**
 * Our document as Markdown, for a model to read (docs/design/m6-ai-mcp.md, "Markdown, both ways"): CommonMark with
 * GitHub's tables, task lists and alerts, and the **agent dialect** for what Markdown can't hold. What a model writes
 * back is read by `readAgentMarkdown` in packages/import, which understands the same forms; the import screen never
 * turns the dialect on, so people's own Markdown files import exactly as before.
 *
 * The dialect's forms are ordinary Markdown, so a model that doesn't know them still reads sensible text:
 *
 * - a mention: `[@Ada](fw-mention:user/ID)`, `[Plans](fw-mention:page/ID)`, `[2026-12-14](fw-mention:date/2026-12-14)`;
 * - a link to a page, as a block: `[Plans](fw-page:ID)` alone in its paragraph;
 * - a link card: `[Title](fw-card:https://example.com)` alone in its paragraph;
 * - an attachment: `[report.pdf](fw-file:ID)` for a file, `![alt](fw-file:ID)` for an image;
 * - a toggle: a quote whose first line is `[!TOGGLE]`; a callout: `[!NOTE]` and GitHub's other four kinds, or
 *   `[!CALLOUT 🔥]` with any icon, or `[!CALLOUT]` with none;
 * - underline: `<u>…</u>`.
 *
 * What can't be written is listed in `Written.lost`, never dropped without a word (LOSSES says what each means).
 */

/** Names for what a document refers to by id. null: not known to whoever reads (deleted, or a page they can't open). */
export type Names = { readonly user: (id: string) => string | null; readonly page: (id: string) => string | null };

/**
 * Where a whole-workspace export put what a page links to (docs/design/workspace-export.md, "Page text"): a relative
 * address from the page's own file, already encoded, or null for a page or file outside the export, which is then
 * written as text with no link. Without it the agent dialect's `fw-page:` and `fw-file:` addresses are written.
 */
export type Paths = { readonly page: (id: string) => string | null; readonly file: (id: string) => string | null };

/** The link schemes of the agent dialect. */
export const SCHEMES = { mention: "fw-mention:", page: "fw-page:", card: "fw-card:", file: "fw-file:" } as const;

/** GitHub's alert kinds and the icon each becomes; a callout with another icon is written `[!CALLOUT icon]`. */
export const ALERTS: Readonly<Record<string, string>> = { NOTE: "ℹ️", TIP: "💡", IMPORTANT: "❗", WARNING: "⚠️", CAUTION: "🛑" };

/**
 * What Markdown can't keep, each with an example. Reading back what was written gives the same document except for
 * these (the property test in markdown.test.ts checks exactly that).
 */
/** The longest callout icon the dialect carries, in UTF-16 units. */
export const ICON_MAX = 64;
/** A callout icon the dialect carries: visible, not empty, at most ICON_MAX. */
export const isIcon = (icon: string): boolean => icon !== "" && icon.length <= ICON_MAX && !/[\u0000-\u001f\u007f-\u009f]/.test(icon);
/** A date as a date mention holds it: YYYY-MM-DD, a day that exists. */
export const isDate = (value: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
};

export const LOSSES = {
  /** A paragraph with nothing in it: Markdown has no empty paragraph. "a", "", "b" comes back as "a", "b". */
  "empty-paragraph": "empty paragraphs",
  /** A table cell holding two paragraphs comes back as one, with two line breaks between them. */
  "table-cell-paragraphs": "table cells with more than one paragraph",
  /** Markdown's tables have one header row, the first: other header cells come back as ordinary ones, and the first row as headers. */
  "table-header": "header cells outside a table's first row, or ordinary cells in it",
  /** Markdown aligns whole columns: a cell aligned unlike the first cell of its column comes back as that one. */
  "table-align": "cells aligned unlike the rest of their column",
  /** An image's width: Markdown has no way to say it. */
  "image-width": "image widths",
  /** A code block's language with a space in it comes back as its first word, or none when it starts with one; an empty one as none. */
  "code-language": "code languages that are empty or have spaces",
  /** A carriage return in a code block comes back as a line break: Markdown takes it for the end of a line. */
  "code-carriage-return": "carriage returns in code blocks",
  /** A link card titled with nothing, or with its own address, comes back with no title: it shows the address either way. */
  "card-title": "link cards titled with nothing or their own address",
  /** A callout's icon that is empty, longer than ICON_MAX or holds control characters comes back as none. */
  "callout-icon": "callout icons that are empty, very long or hold control characters",
  /** A date mention whose date doesn't exist ("2026-13-01", "tomorrow") comes back as its text. */
  "date-mention": "date mentions of dates that don't exist",
} as const;
export type Loss = keyof typeof LOSSES;

export type WrittenBlock = { readonly id: string | null; readonly type: string; readonly markdown: string };
export type Written = {
  readonly markdown: string;
  /** Each top-level block as it was written, with its id: tools name blocks by these. */
  readonly blocks: readonly WrittenBlock[];
  readonly lost: readonly Loss[];
};

type Place = "flow" | "heading" | "cell";
type Segment = { readonly text: string; readonly marks: ReadonlySet<string>; readonly href: string | null } | { readonly atom: string };
type ListKind = { readonly kind: "bullet" | "ordered"; readonly marker: string };

/**
 * Characters that mean something somewhere in Markdown, escaped wherever they appear in text. GitHub also makes links of
 * bare addresses (`https://…`, `www.…`, emails), and does it again after escapes are read, so an escape alone can't
 * keep one as text: it makes the link one the parser didn't find in the source, which the dialect's reader keeps as
 * text. A bare address a model writes stays a link.
 */
const SPECIAL = /[\\`*_[\]<>|~&@#!]|(?<=(?:https?|ftp|mailto|xmpp)):|(?<=www)\./giu;
/** At the start of a block's text, these begin a list, a setext underline or a thematic break. */
const LINE_START = /^(?:[-+=]|\d+(?=[.)]))/u;
const ALNUM_START = /^[\p{L}\p{N}]/u;
const ALNUM_END = /[\p{L}\p{N}]$/u;

/** Spaces and tabs at the edges of a block's text, which Markdown strips, as character references it keeps. */
const edge = (s: string) => s.replace(/[ \t]/g, (c) => (c === " " ? "&#32;" : "&#9;"));

/** Text as Markdown that reads back as exactly that text. */
export function escapeText(text: string, atStart: boolean, atEnd: boolean): string {
  let body = text.replace(SPECIAL, (m) => `\\${m}`).replace(/\r/g, "&#13;").replace(/\n/g, "&#10;");
  if (atStart) {
    const lead = /^[ \t]+/.exec(body)?.[0] ?? "";
    body = edge(lead) + body.slice(lead.length);
    if (lead === "") body = body.replace(LINE_START, (m) => (/\d/.test(m) ? `${m}\\` : `\\${m}`));
  }
  if (atEnd) {
    const trail = /[ \t]+$/.exec(body)?.[0] ?? "";
    // Text that is all spaces was already made safe at the start.
    if (trail !== "" && !body.endsWith(";")) body = body.slice(0, body.length - trail.length) + edge(trail);
  }
  return body;
}

/** Inline code: a run of backticks longer than any inside, padded when the code starts or ends with one or a space. */
function codeSpan(text: string): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = "`".repeat(longest + 1);
  // CommonMark takes a space off each end of code that starts and ends with one, unless it is all spaces.
  const pad = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && !/^ +$/.test(text)) ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

/**
 * A link's address, in angle brackets when it holds what would end a bare one. In a table cell a pipe is `\|`: GitHub
 * splits the row at any other, and takes the backslash off before reading the link.
 */
export function destination(href: string, place: Place = "flow"): string {
  const escaped = href.replace(place === "cell" ? /[\\&<>|]/g : /[\\&<>]/g, (m) => `\\${m}`);
  return href === "" || /[\s()<>]/.test(href) ? `<${escaped}>` : escaped;
}

/**
 * Whether reading back the container's blocks gives its empty paragraphs back. Nothing is written for one, and the
 * reader adds a paragraph only where one must be: first in a list item, task or toggle, and alone in an empty quote,
 * callout or page. A task's empty first paragraph is the exception: its box is written, and read back as one.
 */
function restores(parent: PMNode): boolean {
  const kept: PMNode[] = [];
  parent.forEach((child, _o, i) => {
    // A task's first paragraph is always kept: its box holds the line, empty or not.
    if (child.type.name !== "paragraph" || child.childCount > 0 || (i === 0 && parent.type.name === "todo")) kept.push(child);
  });
  const opens = ["listItem", "todo", "toggle"].includes(parent.type.name);
  const back = opens ? (kept[0]?.type.name === "paragraph" ? kept.length : kept.length + 1) : Math.max(kept.length, 1);
  return back === parent.childCount;
}

/** An id in a dialect address, encoded so no character of it can end the address. */
const idPart = (id: string) => encodeURIComponent(id).replace(/[()!'*~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Marks as a person reads them. */
const READ_AS: Readonly<Record<string, readonly [string, string]>> = { bold: ["**", "**"], italic: ["*", "*"], strike: ["~~", "~~"], underline: ["<u>", "</u>"] };

class Writer {
  readonly names: Names;
  readonly paths: Paths | null;
  readonly lost = new Set<Loss>();
  /** Whether a person reads it, and nothing reads it back (`readable`). */
  readonly plain: boolean;

  constructor(names: Names, paths: Paths | null, plain = false) {
    this.names = names;
    this.paths = paths;
    this.plain = plain;
  }

  /** Text, with what Markdown would read in it escaped; as it is for a person. */
  private said(text: string, atStart: boolean, atEnd: boolean): string {
    return this.plain ? text.replace(/[\r\n]+/g, " ") : escapeText(text, atStart, atEnd);
  }

  private address(href: string, place: Place = "flow"): string {
    return this.plain ? href : destination(href, place);
  }

  /** A container's blocks, a blank line between each. Lists of one kind next to each other alternate markers. */
  children(parent: PMNode): string[] {
    if (!restores(parent)) this.lost.add("empty-paragraph");
    const out: string[] = [];
    let previous: ListKind | null = null;
    parent.forEach((child) => {
      const { lines, list } = this.block(child, previous);
      if (lines.length === 0) return;
      if (out.length > 0) out.push("");
      out.push(...lines);
      previous = list;
    });
    return out;
  }

  block(node: PMNode, previous: ListKind | null): { lines: string[]; list: ListKind | null } {
    switch (node.type.name) {
      case "paragraph":
        // An empty paragraph writes nothing; `children` says when reading back can't bring it back.
        return { lines: node.childCount === 0 ? [] : this.inline(node, "flow").split("\n"), list: null };
      case "heading": {
        const hashes = "#".repeat(node.attrs["level"] as number);
        const text = this.inline(node, "heading");
        return { lines: [text === "" ? hashes : `${hashes} ${text}`], list: null };
      }
      case "bulletList": {
        const marker = previous?.kind === "bullet" && previous.marker === "-" ? "*" : "-";
        const lines: string[] = [];
        node.forEach((item, _o, i) => {
          if (i > 0) lines.push("");
          lines.push(...this.item(item, `${marker} `, 2));
        });
        return { lines, list: { kind: "bullet", marker } };
      }
      case "orderedList": {
        const delimiter = previous?.kind === "ordered" && previous.marker === "." ? ")" : ".";
        const start = node.attrs["start"] as number;
        const lines: string[] = [];
        node.forEach((item, _o, i) => {
          if (i > 0) lines.push("");
          const number = `${start + i}${delimiter} `;
          lines.push(...this.item(item, number, number.length));
        });
        return { lines, list: { kind: "ordered", marker: delimiter } };
      }
      case "todo": {
        // Next to another task list of the same marker, a todo joins it, which reads back the same: each task
        // becomes its own todo. Next to a bullet list it would join that list too, which also reads back the same.
        const marker = previous?.kind === "bullet" ? previous.marker : "-";
        const box = node.attrs["checked"] === true ? "[x]" : "[ ]";
        // What follows the box lines up under the text after the list marker, not after the box.
        return { lines: this.item(node, `${marker} ${box} `, 2), list: { kind: "bullet", marker } };
      }
      case "toggle":
        return { lines: this.quoted(this.marked("[!TOGGLE]", node)), list: null };
      case "quote":
        return { lines: this.quoted(this.children(node)), list: null };
      case "callout":
        return { lines: this.quoted(this.marked(this.calloutMarker(node.attrs["icon"] as string | null), node)), list: null };
      case "code":
        return { lines: this.code(node), list: null };
      case "divider":
        return { lines: ["---"], list: null };
      case "image": {
        if (node.attrs["width"] !== null) this.lost.add("image-width");
        const alt = this.said(node.attrs["alt"] as string, false, false);
        const id = node.attrs["attachmentId"] as string | null;
        if (id !== null && this.paths !== null) {
          const path = this.paths.file(id);
          return { lines: [path === null ? this.said(alt === "" ? "an image" : (node.attrs["alt"] as string), true, true) : `![${alt}](${path})`], list: null };
        }
        const src = id === null ? this.address(node.attrs["url"] as string) : `${SCHEMES.file}${idPart(id)}`;
        return { lines: [`![${alt}](${src})`], list: null };
      }
      case "file": {
        const name = this.said(node.attrs["name"] as string, false, false);
        const id = node.attrs["attachmentId"] as string;
        if (this.paths !== null) {
          const path = this.paths.file(id);
          return { lines: [path === null ? this.said(node.attrs["name"] as string, true, true) : `[${name}](${path})`], list: null };
        }
        return { lines: [`[${name}](${SCHEMES.file}${idPart(id)})`], list: null };
      }
      case "pageLink": {
        const id = node.attrs["pageId"] as string;
        const title = this.said(this.names.page(id) ?? "a page", false, false);
        if (this.paths !== null) {
          const path = this.paths.page(id);
          return { lines: [path === null ? this.said(this.names.page(id) ?? "a page", true, true) : `[${title}](${path})`], list: null };
        }
        return { lines: [`[${title}](${SCHEMES.page}${idPart(id)})`], list: null };
      }
      case "linkCard": {
        const url = node.attrs["url"] as string;
        const given = node.attrs["title"] as string | null;
        const href = `${SCHEMES.card}${url}`;
        if (given === "" || given === url || given === href) this.lost.add("card-title");
        const title = given === null || given === "" ? url : given;
        return { lines: [`[${this.said(title, false, false)}](${this.address(href)})`], list: null };
      }
      case "table":
        return { lines: this.table(node), list: null };
      default:
        throw new Error(`can't write a ${node.type.name} block`);
    }
  }

  /**
   * A quote's marker line and its blocks. A first paragraph continues the marker's line, which is how GitHub writes
   * alerts; anything else starts after a blank line, since not every block can interrupt a paragraph.
   */
  private marked(marker: string, node: PMNode): string[] {
    const lines = this.children(node);
    const first = node.firstChild;
    const joins = first?.type.name === "paragraph" && first.childCount > 0;
    return lines.length === 0 ? [marker] : joins ? [marker, ...lines] : [marker, "", ...lines];
  }

  private calloutMarker(icon: string | null): string {
    if (icon === null) return "[!CALLOUT]";
    if (!isIcon(icon)) {
      this.lost.add("callout-icon");
      return "[!CALLOUT]";
    }
    const alert = Object.entries(ALERTS).find(([, value]) => value === icon)?.[0];
    if (alert !== undefined) return `[!${alert}]`;
    // Every ASCII character but letters and digits, and any space, percent-encoded: nothing in it can be syntax.
    return `[!CALLOUT ${icon.replace(/[\u0000-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u007f]|\s/gu, (c) => [...new TextEncoder().encode(c)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join(""))}]`;
  }

  /** A list item or task: the marker on its first line, the rest indented by `width`, to line up under its text. */
  private item(node: PMNode, marker: string, width: number): string[] {
    const lines = this.children(node);
    // An empty first paragraph left nothing to put on the marker's line: the item starts with a blank line.
    const first = node.firstChild;
    const startsEmpty = first?.type.name === "paragraph" && first.childCount === 0;
    const indent = " ".repeat(width);
    if (startsEmpty) {
      if (lines.length === 0) return [marker.trimEnd()];
      // A task's box alone is a paragraph ("[ ]"), which the next line would continue, so a blank line comes first.
      const gap = marker.trimEnd() === marker.trimEnd().replace(/\[[ x]\]$/, "") ? [] : [""];
      return [marker.trimEnd(), ...gap, ...lines.map((l) => (l === "" ? "" : indent + l))];
    }
    return lines.map((l, i) => (i === 0 ? marker + l : l === "" ? "" : indent + l));
  }

  /** Lines in a quote. A quote with nothing written in it is `>`, so it is still there to read back. */
  private quoted(lines: readonly string[]): string[] {
    return lines.length === 0 ? [">"] : lines.map((l) => (l === "" ? ">" : `> ${l}`));
  }

  private code(node: PMNode): string[] {
    const raw = node.textContent;
    if (raw.includes("\r")) this.lost.add("code-carriage-return");
    // Written as line breaks: a carriage return would end a quote's line, losing its `>`.
    const text = raw.replace(/\r\n?/g, "\n");
    const language = (node.attrs["language"] as string | null) ?? "";
    if (/\s/.test(language) || (language === "" && node.attrs["language"] !== null)) this.lost.add("code-language");
    // An info string decodes escapes and character references, so a backslash and an ampersand are escaped.
    const info = (language.split(/\s/)[0] ?? "").replace(/[\\&]/g, (m) => `\\${m}`);
    // A backtick fence can't have a backtick in its info, so a language with one gets a tilde fence.
    const char = info.includes("`") ? "~" : "`";
    // Longer than any run of it in the code, wherever it is: a tab before one can still let it close the fence in a list.
    const longest = Math.max(0, ...[...text.matchAll(char === "`" ? /`+/g : /~+/g)].map((m) => m[0].length));
    const fence = char.repeat(Math.max(3, longest + 1));
    return [`${fence}${info}`, ...(text === "" ? [] : text.split("\n")), fence];
  }

  private table(node: PMNode): string[] {
    const rows: PMNode[] = [];
    node.forEach((row) => rows.push(row));
    const width = rows[0]!.childCount;
    const aligns: (string | null)[] = [];
    rows[0]!.forEach((cell) => aligns.push(cell.attrs["align"] as string | null));
    rows.forEach((row, r) =>
      row.forEach((cell, _o, c) => {
        if ((cell.attrs["header"] === true) !== (r === 0)) this.lost.add("table-header");
        if (cell.attrs["align"] !== aligns[c]) this.lost.add("table-align");
      }),
    );
    const line = (row: PMNode) => {
      const cells: string[] = [];
      row.forEach((cell) => {
        if (cell.childCount > 1) this.lost.add("table-cell-paragraphs");
        const parts: string[] = [];
        cell.forEach((paragraph) => parts.push(this.inline(paragraph, "cell")));
        // One in the text would look like another column.
        cells.push(this.plain ? parts.join("<br><br>").replace(/\|/g, "\\|") : parts.join("<br><br>"));
      });
      return `| ${cells.join(" | ")} |`;
    };
    const rule = `| ${Array.from({ length: width }, (_, c) => {
      const align = aligns[c];
      return align === "center" ? ":---:" : align === "left" ? ":---" : align === "right" ? "---:" : "---";
    }).join(" | ")} |`;
    return [line(rows[0]!), rule, ...rows.slice(1).map(line)];
  }

  /** A text block's content on one line: hard breaks are `<br>`. */
  inline(node: PMNode, place: Place): string {
    if (this.plain) return this.read(node, place);
    const segments: Segment[] = [];
    node.forEach((child) => {
      if (child.isText) {
        const marks = new Set(child.marks.filter((m) => m.type.name !== "link").map((m) => m.type.name));
        const link = child.marks.find((m) => m.type.name === "link");
        segments.push({ text: child.text!, marks, href: link === undefined ? null : (link.attrs["href"] as string) });
      } else if (child.type.name === "hardBreak") {
        segments.push({ atom: "<br>" });
      } else {
        segments.push({ atom: this.mention(child) });
      }
    });
    let out = "";
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i]!;
      if ("atom" in segment) {
        out += segment.atom;
        continue;
      }
      if (segment.href === null) {
        out += this.text(segment, out, out === "", i === segments.length - 1, place);
        continue;
      }
      // A link's segments in a row, by its address, as one link; their own marks inside it.
      let j = i;
      let label = "";
      while (j < segments.length) {
        const next = segments[j]!;
        if ("atom" in next || next.href !== segment.href) break;
        label += this.text(next, label, false, false, place, true);
        j++;
      }
      out += `[${label}](${this.address(segment.href, place)})`;
      i = j - 1;
    }
    return out;
  }

  /** The same for a person: each mark opens and closes once, around all it covers, and a line that breaks on the page breaks. */
  private read(node: PMNode, place: Place): string {
    const children = node.content.content.map((child) => ({ child, marks: child.marks.filter((m) => m.type.name !== "inlineCode") }));
    const signs = (m: Mark): readonly [string, string] => (m.type.name === "link" ? ["[", `](${m.attrs["href"] as string})`] : READ_AS[m.type.name]!);
    /** How many of the next children in a row have it: the longest goes around the others. */
    const reach = (m: Mark, from: number) => {
      let to = from;
      while (to < children.length && children[to]!.marks.some((o) => o.eq(m))) to++;
      return to;
    };
    let out = "";
    const open: Mark[] = [];
    children.forEach(({ child, marks }, i) => {
      const kept = open.findIndex((m) => !marks.some((o) => o.eq(m)));
      for (const m of kept === -1 ? [] : open.splice(kept).toReversed()) out += signs(m)[1];
      const more = marks.filter((m) => !open.includes(m) && !open.some((o) => o.eq(m))).map((m) => ({ m, to: reach(m, i) }));
      for (const { m } of more.sort((a, b) => b.to - a.to)) {
        out += signs(m)[0];
        open.push(m);
      }
      const text = child.isText ? child.text!.replace(/\r\n?|\n/g, place === "flow" ? "\n" : " ") : null;
      if (text !== null) out += child.marks.some((m) => m.type.name === "inlineCode") ? codeSpan(text) : text;
      else if (child.type.name === "hardBreak") out += place === "flow" ? "\n" : "<br>";
      else out += this.mention(child);
    });
    for (const m of open.toReversed()) out += signs(m)[1];
    return out;
  }

  private mention(node: PMNode): string {
    const kind = node.attrs["kind"] as string;
    const id = node.attrs["targetId"] as string;
    if (kind === "date" && !isDate(id)) this.lost.add("date-mention");
    const label = kind === "user" ? `@${this.names.user(id) ?? "someone"}` : kind === "page" ? (this.names.page(id) ?? "a page") : id;
    if (kind === "page" && this.paths !== null) {
      const path = this.paths.page(id);
      return path === null ? this.said(label, false, false) : `[${this.said(label, false, false)}](${path})`;
    }
    return `[${this.said(label, false, false)}](${SCHEMES.mention}${kind}/${idPart(id)})`;
  }

  /** One run of text with the same marks. Bold, italic and strike are Markdown when that reads back safely, else HTML. */
  private text(segment: Extract<Segment, { text: string }>, before: string, atStart: boolean, atEnd: boolean, place: Place, inLink = false): string {
    const { text, marks } = segment;
    // Inline code can't be Markdown's with a line break in it (the break would end the line, and a container's prefix
    // with it), in a table cell with a pipe or backslash (GitHub splits the row before reading code), or in a link's
    // text with a bracket (`[`]:`…` reads as a reference definition): it is HTML then, its text escaped as any text,
    // a break as a character reference.
    const html = /[\r\n]/.test(text) || (place === "cell" && /[|\\]/.test(text)) || (inLink && /[[\]]/.test(text));
    const code = marks.has("inlineCode") && !html;
    const wrapped = marks.size > 0;
    let body = code ? codeSpan(text) : this.said(text, atStart && !wrapped, atEnd && !wrapped);
    if (marks.has("inlineCode") && html) body = `<code>${body}</code>`;
    const bold = marks.has("bold");
    const italic = marks.has("italic");
    const strike = marks.has("strike");
    // Markdown's own delimiters open and close only beside letters or digits, and never right after another.
    // Not around code: written as HTML, it starts and ends with a tag, which `*` beside it can't open or close on.
    const markdown = !marks.has("inlineCode") && ALNUM_START.test(text) && ALNUM_END.test(text) && !/[*~]$/.test(before);
    if (markdown && (bold || italic)) {
      const stars = bold && italic ? "***" : bold ? "**" : "*";
      body = `${stars}${body}${stars}`;
      if (strike) body = `<s>${body}</s>`;
    } else if (markdown && strike) {
      body = `~~${body}~~`;
    } else {
      if (italic) body = `<em>${body}</em>`;
      if (bold) body = `<strong>${body}</strong>`;
      if (strike) body = `<s>${body}</s>`;
    }
    if (marks.has("underline")) body = `<u>${body}</u>`;
    return body;
  }
}

/** The document, or any node holding blocks, as agent-dialect Markdown; with `paths`, as a workspace export writes it. */
export function writeMarkdown(doc: PMNode, names: Names, paths: Paths | null = null): Written {
  return written(doc, new Writer(names, paths));
}

/**
 * The document for a person to read before it is made (decision 0180): the same Markdown, without what is only there for
 * a program to read it back by. No escapes in text, and bold is `**` also beside a sign. Never read it back: a star that is text
 * looks like one that isn't.
 */
export const readable = (doc: PMNode, names: Names): string => written(doc, new Writer(names, null, true)).markdown;

function written(doc: PMNode, writer: Writer): Written {
  if (!restores(doc)) writer.lost.add("empty-paragraph");
  const blocks: WrittenBlock[] = [];
  let previous: ListKind | null = null;
  doc.forEach((child) => {
    const { lines, list } = writer.block(child, previous);
    if (lines.length > 0) previous = list;
    blocks.push({ id: (child.attrs["id"] as string | null | undefined) ?? null, type: child.type.name, markdown: lines.join("\n") });
  });
  return { markdown: blocks.filter((b) => b.markdown !== "").map((b) => b.markdown).join("\n\n"), blocks, lost: [...writer.lost] };
}
