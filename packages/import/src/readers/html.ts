import { because, type Reason } from "../reasons.ts";
import { defaultTreeAdapter, parse, parseFragment, type DefaultTreeAdapterMap, type TreeAdapter } from "parse5";
import { listBlocks, type ListEntry } from "../ir.ts";
import { LIMITS } from "../limits.ts";
import { stem } from "../paths.ts";
import { Reporter } from "../report.ts";
import { clean } from "../text.ts";
import { ReaderLimit, type Block, type FrontMatterValue, type Inline, type LinkRef, type MarkName, type ParsedPage, type TableCell } from "../types.ts";

type Map5 = DefaultTreeAdapterMap;
type Node5 = Map5["node"];
type Element5 = Map5["element"];

const MARK_TAGS: Record<string, MarkName> = { strong: "bold", b: "bold", em: "italic", i: "italic", u: "underline", s: "strike", del: "strike", strike: "strike", code: "inlineCode" };
const DROPPED = new Set(["script", "style", "template", "iframe", "object", "embed", "svg", "canvas", "math", "link", "meta", "base", "audio", "video", "source", "track", "map", "area"]);
const CONTAINERS = new Set(["div", "section", "article", "main", "header", "footer", "nav", "figure", "figcaption", "address", "center", "form", "fieldset", "noscript", "dl", "dt", "dd", "hgroup", "search"]);
const TEXT_CONTROLS = new Set(["textarea", "select", "option", "optgroup", "button", "label", "legend"]);
const HEADINGS: Record<string, 1 | 2 | 3> = { h1: 1, h2: 2, h3: 3, h4: 3, h5: 3, h6: 3 };

/** A parse5 tree adapter that aborts once the document has too many elements. */
export function countingAdapter(limit: number): TreeAdapter<Map5> {
  let count = 0;
  return {
    ...defaultTreeAdapter,
    createElement(tagName, namespaceURI, attrs) {
      if (++count > limit) throw new ReaderLimit(`more than ${limit} elements`);
      return defaultTreeAdapter.createElement(tagName, namespaceURI, attrs);
    },
  };
}

const isElement = (node: Node5): node is Element5 => "tagName" in node;
const attr = (el: Element5, name: string): string | null => el.attrs.find((a) => a.name === name)?.value ?? null;
const children = (node: Node5): Node5[] => ("childNodes" in node ? node.childNodes : []);
const isWhitespace = (node: Node5) => node.nodeName === "#text" && /^[ \t\n\f\r]*$/.test((node as Map5["textNode"]).value);

/** All text under a node, iteratively. */
function textUnder(root: Node5): string {
  const parts: string[] = [];
  const stack: Node5[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.nodeName === "#text") parts.push((node as Map5["textNode"]).value);
    else if (isElement(node) && node.tagName === "br") parts.push("\n");
    else if (isElement(node) && node.tagName === "img") parts.push(attr(node, "alt") ?? "");
    else if (!isElement(node) || !DROPPED.has(node.tagName)) {
      const list = children(node);
      for (let i = list.length - 1; i >= 0; i--) stack.push(list[i]!);
    }
  }
  return parts.join("");
}

type Frame = { blocks: Block[]; run: Inline[] };

/** HTML whitespace collapsing over one inline run. Returns null if nothing visible remains. */
function collapse(run: readonly Inline[]): Inline[] | null {
  const out: Inline[] = [];
  let atSpace = true;
  for (const item of run) {
    if (item.k !== "text") {
      out.push(item);
      atSpace = item.k === "break";
      continue;
    }
    let text = item.text.replace(/[ \t\n\f\r]+/g, " ");
    if (atSpace && text.startsWith(" ")) text = text.slice(1);
    if (text === "") continue;
    atSpace = text.endsWith(" ");
    out.push({ ...item, text });
  }
  for (let i = out.length - 1; i >= 0; i--) {
    const item = out[i]!;
    if (item.k !== "text") break;
    const text = item.text.replace(/ +$/, "");
    if (text !== "") {
      out[i] = { ...item, text };
      break;
    }
    out.splice(i, 1);
  }
  return out.length > 0 ? out : null;
}

class HtmlReader {
  readonly report: Reporter;
  private readonly usedCheckboxes = new WeakSet<Element5>();
  private styled = false;

  constructor(report: Reporter) {
    this.report = report;
  }

  private flush(frame: Frame): void {
    const run = collapse(frame.run);
    frame.run = [];
    if (run) frame.blocks.push({ k: "paragraph", children: run });
  }

  /** Blocks for a node's children. Bare inline content becomes paragraphs. */
  blocksOf(parent: Node5, marks: readonly MarkName[], link: LinkRef | undefined, depth: number): Block[] {
    const frame: Frame = { blocks: [], run: [] };
    for (const child of children(parent)) this.visit(child, frame, marks, link, depth);
    this.flush(frame);
    return frame.blocks;
  }

  private noteAttributes(el: Element5): void {
    const style = attr(el, "style");
    if (!this.styled && (style !== null || attr(el, "class") !== null)) {
      this.styled = true;
      this.report.add("styling", "skipped", { reason: because("styling") });
    }
    if (attr(el, "hidden") !== null || (style !== null && /display\s*:\s*none/i.test(style))) {
      this.report.add("hidden", "approximate", { reason: because("hidden") });
    }
  }

  /** Content reduced to its text still counts in the report: every element and comment under it. */
  private noteSubtree(root: Node5, reason: Reason, exactTags: ReadonlySet<string> = new Set()): void {
    const stack: Node5[] = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.nodeName === "#comment") this.report.add("comment", "skipped", { reason: because("html-comment") });
      if (isElement(node)) {
        const href = node.tagName === "a" ? attr(node, "href") : null;
        const construct = node.tagName === "a" && href !== null ? "link" : node.tagName === "img" ? "image" : node.tagName;
        if (exactTags.has(node.tagName)) this.report.add(construct, "exact");
        else this.report.add(construct, "approximate", { reason, preserved: href ?? undefined });
      }
      for (const child of children(node)) stack.push(child);
    }
  }

  private noteComments(parent: Node5): void {
    for (const child of children(parent)) {
      if (child.nodeName === "#comment") this.report.add("comment", "skipped", { reason: because("html-comment") });
    }
  }

  private visit(node: Node5, frame: Frame, marks: readonly MarkName[], link: LinkRef | undefined, depth: number): void {
    const inlineText = (text: string, m: readonly MarkName[] = marks) => frame.run.push(link ? { k: "text", text, marks: [...m], link } : { k: "text", text, marks: [...m] });
    if (node.nodeName === "#text") {
      inlineText((node as Map5["textNode"]).value);
      return;
    }
    if (node.nodeName === "#comment") {
      const data = (node as Map5["commentNode"]).data;
      if (data.startsWith("[CDATA[")) {
        this.report.add("cdata", "approximate", { reason: because("cdata") });
        inlineText(data.slice(7).replace(/\]\]$/, ""));
      } else {
        this.report.add("comment", "skipped", { reason: because("html-comment") });
      }
      return;
    }
    if (!isElement(node)) return;
    const tag = node.tagName;
    if (depth > LIMITS.walkDepth) {
      this.noteSubtree(node, because("kept-as-text-too-deep"));
      inlineText(textUnder(node));
      return;
    }
    if (tag === "frameset") throw new ReaderLimit("framesets discard content");
    if (DROPPED.has(tag)) {
      this.report.add(tag, "skipped", { reason: because("element-dropped") });
      return;
    }
    this.noteAttributes(node);
    const mark = MARK_TAGS[tag];
    if (mark) {
      this.report.add(tag, "exact");
      for (const child of children(node)) this.visit(child, frame, marks.includes(mark) ? marks : [...marks, mark], link, depth + 1);
      return;
    }
    switch (tag) {
      case "a":
        this.anchor(node, frame, marks, link, depth);
        return;
      case "br":
        this.report.add(tag, "exact");
        frame.run.push(link ? { k: "break", link } : { k: "break" });
        return;
      case "img":
        this.image(node, frame, marks, link);
        return;
      case "input":
        this.input(node, inlineText);
        return;
      case "mark":
        // No highlight mark in our format: the text keeps its emphasis as bold.
        this.report.add(tag, "approximate", { reason: because("highlight-as-bold") });
        for (const child of children(node)) this.visit(child, frame, marks.includes("bold") ? marks : [...marks, "bold"], link, depth + 1);
        return;
      case "span":
        this.report.add(tag, "exact");
        for (const child of children(node)) this.visit(child, frame, marks, link, depth + 1);
        return;
    }
    if (TEXT_CONTROLS.has(tag)) {
      this.report.add(tag, "approximate", { reason: because("form-control") });
      for (const child of children(node)) this.visit(child, frame, marks, link, depth + 1);
      return;
    }
    const block = this.blockElement(node, marks, link, depth);
    if (block) {
      this.flush(frame);
      frame.blocks.push(...block);
      return;
    }
    if (CONTAINERS.has(tag)) {
      this.report.add(tag, tag === "noscript" ? "approximate" : "exact", tag === "noscript" ? { reason: because("noscript") } : {});
      this.flush(frame);
      for (const child of children(node)) this.visit(child, frame, marks, link, depth + 1);
      this.flush(frame);
      return;
    }
    this.report.add(tag, "approximate", { reason: because("unknown-element") });
    for (const child of children(node)) this.visit(child, frame, marks, link, depth + 1);
  }

  private anchor(node: Element5, frame: Frame, marks: readonly MarkName[], link: LinkRef | undefined, depth: number): void {
    const href = attr(node, "href");
    if (href === null) {
      this.report.add("a", "approximate", { reason: because("anchor-without-href") });
      for (const child of children(node)) this.visit(child, frame, marks, link, depth + 1);
      return;
    }
    const ref: LinkRef = { href: href.trim(), title: attr(node, "title") };
    const before = frame.run.length;
    const blocksBefore = frame.blocks.length;
    for (const child of children(node)) this.visit(child, frame, marks, ref, depth + 1);
    const wroteText = frame.run.slice(before).some((i) => i.k !== "text" || i.text.trim() !== "") || frame.blocks.length > blocksBefore;
    if (!wroteText) frame.run.push({ k: "text", text: ref.href, marks: [...marks], link: ref });
  }

  private image(node: Element5, frame: Frame, marks: readonly MarkName[], link: LinkRef | undefined): void {
    const src = attr(node, "src")?.trim() ?? "";
    const alt = attr(node, "alt") ?? "";
    if (src === "" || /^data:/i.test(src)) {
      this.report.add("image", "skipped", { reason: src === "" ? because("image-no-source") : because("image-data-url") });
      if (alt !== "") frame.run.push(link ? { k: "text", text: alt, marks: [...marks], link } : { k: "text", text: alt, marks: [...marks] });
      return;
    }
    const item: Inline = { k: "image", src, alt, title: attr(node, "title") };
    frame.run.push(link ? { ...item, link } : item);
  }

  private input(node: Element5, inlineText: (text: string) => void): void {
    if (this.usedCheckboxes.has(node)) {
      this.report.add("input", "exact");
      return;
    }
    const type = (attr(node, "type") ?? "text").toLowerCase();
    if (type === "checkbox" || type === "radio") {
      this.report.add("input", "approximate", { reason: because("form-control") });
      inlineText(attr(node, "checked") !== null ? "[x] " : "[ ] ");
    } else if (type !== "hidden" && attr(node, "value")) {
      this.report.add("input", "approximate", { reason: because("form-control") });
      inlineText(attr(node, "value") as string);
    } else {
      this.report.add("input", "skipped", { reason: because("form-control-empty") });
    }
  }

  private blockElement(node: Element5, marks: readonly MarkName[], link: LinkRef | undefined, depth: number): Block[] | null {
    const tag = node.tagName;
    const level = HEADINGS[tag];
    if (level) return this.heading(node, level, marks, link, depth);
    switch (tag) {
      case "p":
        this.report.add(tag, "exact");
        return this.blocksOf(node, marks, link, depth + 1);
      case "ul":
      case "ol":
        return this.list(node, marks, link, depth);
      case "li": {
        this.report.add(tag, "approximate", { reason: because("list-item-outside-list") });
        return listBlocks([this.entry(node, marks, link, depth)], false, 1).blocks;
      }
      case "blockquote":
        this.report.add(tag, "exact");
        return [{ k: "quote", children: this.blocksOf(node, marks, link, depth + 1) }];
      case "aside":
        this.report.add(tag, "exact");
        return [{ k: "callout", children: this.blocksOf(node, marks, link, depth + 1) }];
      case "pre":
        return [this.pre(node)];
      case "hr":
        this.report.add(tag, "exact");
        return [{ k: "divider" }];
      case "table":
        return this.table(node, marks, link, depth);
      case "details":
        return [this.details(node, marks, link, depth)];
      default:
        return null;
    }
  }

  private heading(node: Element5, level: 1 | 2 | 3, marks: readonly MarkName[], link: LinkRef | undefined, depth: number): Block[] {
    const inner = this.blocksOf(node, marks, link, depth + 1);
    const first = inner[0];
    const approximate = node.tagName > "h3" || inner.length > 1 || (first !== undefined && first.k !== "paragraph");
    this.report.add(node.tagName, approximate ? "approximate" : "exact", approximate ? { reason: node.tagName > "h3" ? because("html-heading-level") : because("heading-blocks-moved") } : {});
    if (first?.k === "paragraph") return [{ k: "heading", level, children: first.children }, ...inner.slice(1)];
    return [{ k: "heading", level, children: [] }, ...inner];
  }

  private checkboxIn(li: Element5): Element5 | null {
    const firstOf = (parent: Node5) => children(parent).find((c) => !isWhitespace(c));
    let first = firstOf(li);
    if (first && isElement(first) && (first.tagName === "p" || first.tagName === "label")) first = firstOf(first);
    return first && isElement(first) && first.tagName === "input" && attr(first, "type")?.toLowerCase() === "checkbox" ? first : null;
  }

  private entry(li: Element5, marks: readonly MarkName[], link: LinkRef | undefined, depth: number): ListEntry {
    const box = this.checkboxIn(li);
    if (box) this.usedCheckboxes.add(box);
    return { checked: box ? attr(box, "checked") !== null : null, blocks: this.blocksOf(li, marks, link, depth + 2) };
  }

  private list(node: Element5, marks: readonly MarkName[], link: LinkRef | undefined, depth: number): Block[] {
    const ordered = node.tagName === "ol";
    const startAttr = attr(node, "start");
    const parsed = startAttr === null ? 1 : Number.parseInt(startAttr, 10);
    const start = Number.isFinite(parsed) ? parsed : 1;
    const entries: ListEntry[] = [];
    let repaired = false;
    const numbering = ordered && (attr(node, "reversed") !== null || attr(node, "type") !== null || children(node).some((c) => isElement(c) && attr(c, "value") !== null));
    for (const child of children(node)) {
      if (isWhitespace(child) || child.nodeName === "#comment") {
        if (child.nodeName === "#comment") this.visit(child, { blocks: [], run: [] }, marks, link, depth);
        continue;
      }
      if (isElement(child) && child.tagName === "li") {
        this.report.add("li", "exact");
        entries.push(this.entry(child, marks, link, depth));
      } else if (isElement(child) && (child.tagName === "ul" || child.tagName === "ol") && entries.length > 0) {
        repaired = true;
        entries.at(-1)!.blocks.push(...this.list(child, marks, link, depth + 2));
      } else {
        repaired = true;
        const frame: Frame = { blocks: [], run: [] };
        this.visit(child, frame, marks, link, depth + 2);
        this.flush(frame);
        if (frame.blocks.length > 0) entries.push({ checked: null, blocks: frame.blocks });
      }
    }
    const { blocks, split } = listBlocks(entries, ordered, start);
    const approximate = repaired || split || numbering;
    const reason = numbering ? because("list-numbering-style") : split ? because("list-split") : because("list-repaired");
    this.report.add(node.tagName, approximate ? "approximate" : "exact", approximate ? { reason } : {});
    return blocks;
  }

  private pre(node: Element5): Block {
    let language: string | null = null;
    const code = children(node).find((c): c is Element5 => isElement(c) && c.tagName === "code");
    if (code) language = /(?:^|\s)(?:language|lang)-([^\s]+)/.exec(attr(code, "class") ?? "")?.[1] ?? null;
    const plain = new Set(["code", "span", "br"]);
    const stack = [...children(node)];
    let other = false;
    while (stack.length > 0 && !other) {
      const n = stack.pop()!;
      if (isElement(n) && !plain.has(n.tagName)) other = true;
      stack.push(...children(n));
    }
    this.report.add("pre", other ? "approximate" : "exact", other ? { reason: because("nested-text-only") } : {});
    for (const child of children(node)) this.noteSubtree(child, because("code-block-text"), plain);
    return { k: "code", language, text: textUnder(node) };
  }

  private details(node: Element5, marks: readonly MarkName[], link: LinkRef | undefined, depth: number): Block {
    const summary = children(node).find((c): c is Element5 => isElement(c) && c.tagName === "summary");
    this.report.add("details", summary ? "exact" : "approximate", summary ? {} : { reason: because("details-no-summary") });
    const head: Block[] = summary ? this.blocksOf(summary, marks, link, depth + 2) : [];
    if (summary) this.report.add("summary", "exact");
    const frame: Frame = { blocks: [], run: [] };
    for (const child of children(node)) if (child !== summary) this.visit(child, frame, marks, link, depth + 1);
    this.flush(frame);
    const first = head[0];
    const leading: Block[] = first?.k === "paragraph" ? head : [{ k: "paragraph", children: [] }, ...head];
    return { k: "toggle", children: [...leading, ...frame.blocks] };
  }

  private table(node: Element5, marks: readonly MarkName[], link: LinkRef | undefined, depth: number): Block[] {
    const before: Block[] = [];
    const trs: Element5[] = [];
    this.noteComments(node);
    for (const child of children(node)) {
      if (!isElement(child)) continue;
      if (child.tagName === "caption") {
        this.report.add("caption", "approximate", { reason: because("table-caption") });
        before.push(...this.blocksOf(child, marks, link, depth + 1));
      } else if (child.tagName === "tr") {
        trs.push(child);
      } else if (["thead", "tbody", "tfoot"].includes(child.tagName)) {
        this.report.add(child.tagName, "exact");
        this.noteComments(child);
        for (const row of children(child)) if (isElement(row) && row.tagName === "tr") trs.push(row);
      } else if (child.tagName === "colgroup") {
        this.report.add("colgroup", "skipped", { reason: because("table-columns") });
      }
    }
    const rows: TableCell[][] = [];
    const pending: number[] = [];
    let placed = 0;
    let spanned = false;
    const place = (row: TableCell[], cell: TableCell) => {
      if (++placed > LIMITS.tableCells) throw new TableTooLarge();
      row.push(cell);
    };
    try {
      for (const tr of trs) {
        this.report.add("tr", "exact");
        this.noteComments(tr);
        const row: TableCell[] = [];
        const skipPending = () => {
          while ((pending[row.length] ?? 0) > 0) {
            pending[row.length]!--;
            place(row, { header: false, blocks: [] });
          }
        };
        for (const cellNode of children(tr)) {
          if (!isElement(cellNode) || (cellNode.tagName !== "td" && cellNode.tagName !== "th")) continue;
          this.report.add(cellNode.tagName, "exact");
          skipPending();
          const colspan = clampSpan(attr(cellNode, "colspan"));
          const rowspan = clampSpan(attr(cellNode, "rowspan"));
          if (colspan > 1 || rowspan > 1) spanned = true;
          const column = row.length;
          const align = cellAlign(cellNode);
          const blocks = this.blocksOf(cellNode, marks, link, depth + 3);
          place(row, align === null ? { header: cellNode.tagName === "th", blocks } : { header: cellNode.tagName === "th", blocks, align });
          for (let k = 1; k < colspan; k++) place(row, { header: false, blocks: [] });
          for (let k = 0; k < colspan; k++) pending[column + k] = rowspan - 1;
        }
        skipPending();
        for (let c = row.length; c < pending.length; c++) {
          if ((pending[c] ?? 0) > 0) {
            while (row.length < c) place(row, { header: false, blocks: [] });
            pending[c]!--;
            place(row, { header: false, blocks: [] });
          }
        }
        rows.push(row);
      }
    } catch (error) {
      if (!(error instanceof TableTooLarge)) throw error;
      this.report.add("table", "approximate", { reason: because("table-too-large") });
      const text = textUnder(node).trim();
      return [...before, ...(text === "" ? [] : [{ k: "paragraph" as const, children: [{ k: "text" as const, text, marks: [] }] }])];
    }
    this.report.add("table", spanned ? "approximate" : "exact", spanned ? { reason: because("table-merged-cells") } : {});
    return [...before, { k: "table", rows }];
  }
}

class TableTooLarge extends Error {}

/** A cell's alignment from its `align` attribute or its style's `text-align`, when it's left, center or right. */
function cellAlign(cell: Element5): "left" | "center" | "right" | null {
  const value = (attr(cell, "align") ?? /(?:^|;)\s*text-align\s*:\s*([a-z]+)/i.exec(attr(cell, "style") ?? "")?.[1] ?? "").trim().toLowerCase();
  return value === "left" || value === "center" || value === "right" ? value : null;
}

function clampSpan(value: string | null): number {
  const parsed = value === null ? 1 : Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(parsed, LIMITS.span);
}

function find(root: Node5, tag: string): Element5 | null {
  const stack: Node5[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isElement(node) && node.tagName === tag) return node;
    const list = children(node);
    for (let i = list.length - 1; i >= 0; i--) stack.push(list[i]!);
  }
  return null;
}

export function readHtml(text: string, path: string): ParsedPage {
  const report = new Reporter(path);
  const document = parse(text, { scriptingEnabled: false, treeAdapter: countingAdapter(LIMITS.htmlElements) });
  if (find(document, "frameset")) throw new ReaderLimit("framesets discard content");
  const html = children(document).find((c): c is Element5 => isElement(c) && c.tagName === "html");
  const head = html && children(html).find((c): c is Element5 => isElement(c) && c.tagName === "head");
  const body = html && children(html).find((c): c is Element5 => isElement(c) && c.tagName === "body");
  const reader = new HtmlReader(report);
  // Comments outside <body> are real source content too: they must be counted, not silently ignored.
  for (const parent of [document, html, head]) {
    if (!parent) continue;
    for (const child of children(parent)) {
      if (child.nodeName === "#comment") report.add("comment", "skipped", { reason: because("html-comment") });
    }
  }
  let titleText = "";
  if (head) {
    for (const child of children(head)) {
      if (!isElement(child)) continue;
      if (child.tagName === "title") {
        if (titleText === "") {
          titleText = textUnder(child).replace(/\s+/g, " ").trim();
          report.add("title", "exact");
        } else {
          report.add("title", "approximate", { reason: because("title-first-only"), preserved: textUnder(child).trim() });
        }
      } else {
        report.add(child.tagName, "skipped", { reason: because("element-dropped") });
      }
    }
  }
  const blocks = body ? reader.blocksOf(body, [], undefined, 1) : [];
  if (titleText === "") {
    const h1 = body ? find(body, "h1") : null;
    titleText = h1 ? textUnder(h1).replace(/\s+/g, " ").trim() : "";
  }
  const properties = Object.create(null) as Record<string, FrontMatterValue>;
  return { kind: "page", path, title: clean(titleText || stem(path)), properties, blocks, report: report.toItems() };
}

/**
 * Raw HTML inside a Markdown page, read as the HTML reader reads a page's body (M4 PR 5), so a `<details>` there is
 * a toggle and a `<script>` is dropped and reported rather than kept as text. Items go to `report`.
 */
export function htmlFragmentBlocks(text: string, report: Reporter, depth: number): Block[] {
  const fragment = parseFragment(text, { scriptingEnabled: false, treeAdapter: countingAdapter(LIMITS.htmlElements) });
  return new HtmlReader(report).blocksOf(fragment, [], undefined, depth);
}
