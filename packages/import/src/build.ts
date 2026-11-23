import { isSafeUrl, MAX_LIST_START, schema } from "@workspace/editor";
import { blockInlines, textOf } from "./ir.ts";
import { LIMITS } from "./limits.ts";
import type { Reporter } from "./report.ts";
import { clean, idOf } from "./text.ts";
import type { Block, Inline, LinkRef, MarkName, ProseMirrorJson, TableCell } from "./types.ts";

/**
 * The one place that turns reader output into a document (design section 7), so every schema restriction is
 * enforced once: marks, empty text, blocks in restricted contexts, list numbering, depth, and link mapping.
 */

export type LinkTarget =
  | { kind: "external"; href: string }
  | { kind: "page"; id: string; title: string; fragment: string | null }
  | { kind: "attachment"; id: string; name: string; size: number; path: string; fragment: string | null }
  | { kind: "unresolved"; target: string };

export type BuildContext = { pageId: string; resolve: (href: string) => LinkTarget; report: Reporter };

type Mode = "flow" | "cell";
type Pm = ProseMirrorJson;

const FORBIDDEN_IN_URL = /[\u0000-\u001f\u007f\s\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\ufeff]/u;

const MARK_ORDER: MarkName[] = ["bold", "italic", "underline", "strike", "inlineCode"];

/** http, https or mailto, percent-encoding characters that are valid in Markdown but not in a stored URL. */
export function safeHref(href: string): string | null {
  if (!href.isWellFormed()) return null;
  if (isSafeUrl(href as unknown)) return href;
  // Encode only what a stored URL can't contain, so an existing %XX isn't encoded twice. Never in the host:
  // an encoded invisible character there would make one host look like another.
  const parts = /^(https?:\/\/)([^/?#]*)(.*)$/is.exec(href);
  if (!parts || FORBIDDEN_IN_URL.test(parts[2]!)) return null;
  const encoded = `${parts[1]}${parts[2]}${parts[3]!.replace(new RegExp(FORBIDDEN_IN_URL.source, "gu"), encodeURIComponent)}`;
  return isSafeUrl(encoded) ? encoded : null;
}

/** Merges adjacent text with the same marks and drops empty text. */
class InlineRun {
  readonly nodes: Pm[] = [];

  text(value: string, marks: readonly MarkName[], href: string | null = null): void {
    const text = clean(value);
    if (text === "") return;
    const ordered = MARK_ORDER.filter((m) => marks.includes(m));
    const pmMarks: NonNullable<Pm["marks"]> = ordered.map((type) => ({ type }));
    if (href !== null) pmMarks.push({ type: "link", attrs: { href } });
    const last = this.nodes.at(-1);
    if (last?.type === "text" && JSON.stringify(last.marks ?? []) === JSON.stringify(pmMarks)) {
      last.text = `${last.text}${text}`;
      return;
    }
    this.nodes.push(pmMarks.length > 0 ? { type: "text", text, marks: pmMarks } : { type: "text", text });
  }

  atom(node: Pm): void {
    this.nodes.push(node);
  }

  get empty(): boolean {
    return this.nodes.length === 0;
  }
}

type Group = { kind: "plain"; item: Inline } | { kind: "link"; link: LinkRef; items: Inline[] } | { kind: "image"; item: Extract<Inline, { k: "image" }> };

function grouped(inlines: readonly Inline[]): Group[] {
  const groups: Group[] = [];
  for (const item of inlines) {
    if (item.k === "image") {
      groups.push({ kind: "image", item });
    } else if (item.link) {
      const last = groups.at(-1);
      if (last?.kind === "link" && last.link === item.link) last.items.push(item);
      else groups.push({ kind: "link", link: item.link, items: [item] });
    } else {
      groups.push({ kind: "plain", item });
    }
  }
  return groups;
}

const isBlank = (g: Group) => g.kind === "plain" && (g.item.k === "text" ? g.item.text.trim() === "" : false);

export class DocBuilder {
  private readonly ctx: BuildContext;
  private readonly seenLinks = new Set<LinkRef>();
  private blocks = 0;
  private cells = 0;

  constructor(ctx: BuildContext) {
    this.ctx = ctx;
  }

  build(blocks: readonly Block[]): Pm {
    const content = this.renderAll(blocks, "flow", 1);
    const doc: Pm = { type: "doc", content: content.length > 0 ? content : [{ type: "paragraph" }] };
    assignIds(doc, this.ctx.pageId);
    return doc;
  }

  private renderAll(blocks: readonly Block[], mode: Mode, depth: number): Pm[] {
    return blocks.flatMap((b) => this.render(b, mode, depth));
  }

  /** Content for a node that must start with a paragraph (list item, todo, toggle). */
  private itemContent(blocks: readonly Block[], depth: number, construct: string): Pm[] {
    const content = this.renderAll(blocks, "flow", depth);
    if (content[0]?.type !== "paragraph") {
      if (content.length > 0) this.ctx.report.add(construct, "approximate", { reason: "empty first paragraph added" });
      content.unshift({ type: "paragraph" });
    }
    return content;
  }

  private flattened(block: Block, construct: string, reason: string): Pm[] {
    this.ctx.report.add(construct, "approximate", { reason });
    return blockInlines(block)
      .filter((line) => line.length > 0)
      .flatMap((line) => this.textBlock("paragraph", {}, line, "cell"));
  }

  private render(block: Block, mode: Mode, depth: number): Pm[] {
    if (++this.blocks > LIMITS.blocksPerPage) throw new RangeError("too many blocks");
    if (depth > LIMITS.buildDepth && block.k !== "paragraph") return this.flattened(block, "nesting", "nested too deeply; kept as paragraphs");
    if (mode === "cell" && block.k !== "paragraph") return this.flattened(block, "table-cell-content", "tables hold only text; kept as paragraphs");
    switch (block.k) {
      case "paragraph":
        return this.textBlock("paragraph", {}, block.children, mode);
      case "heading":
        return this.textBlock("heading", { level: block.level }, block.children, mode);
      case "list": {
        const start = Math.min(Math.max(block.start, 1), MAX_LIST_START);
        if (block.ordered && start !== block.start) this.ctx.report.add("list", "approximate", { reason: `numbering changed: ${block.start} is out of range` });
        const content = block.items.map((item) => ({ type: "listItem", content: this.itemContent(item, depth + 2, "listItem") }));
        return [block.ordered ? { type: "orderedList", attrs: { start }, content } : { type: "bulletList", content }];
      }
      case "todo":
        return [{ type: "todo", attrs: { checked: block.checked }, content: this.itemContent(block.children, depth + 1, "todo") }];
      case "toggle":
        return [{ type: "toggle", content: this.itemContent(block.children, depth + 1, "toggle") }];
      case "quote":
      case "callout": {
        const content = this.renderAll(block.children, "flow", depth + 1);
        return [{ type: block.k, content: content.length > 0 ? content : [{ type: "paragraph" }] }];
      }
      case "code": {
        const text = clean(block.text);
        return [{ type: "code", attrs: { language: block.language === null ? null : clean(block.language) }, ...(text ? { content: [{ type: "text", text }] } : {}) }];
      }
      case "divider":
        return [{ type: "divider" }];
      case "table":
        return this.table(block.rows, depth);
    }
  }

  private table(rows: readonly TableCell[][], depth: number): Pm[] {
    const width = rows.reduce((max, r) => Math.max(max, r.length), 0);
    if (width === 0) {
      this.ctx.report.add("table", "skipped", { reason: "table has no cells" });
      return [];
    }
    if (width * rows.length > LIMITS.tableCells) {
      return this.flattened({ k: "table", rows: rows as TableCell[][] }, "table", "table too large; kept as paragraphs");
    }
    // Counted with padding, before anything is allocated: short rows in a wide table are the expensive case.
    this.cells += width * rows.length;
    if (this.cells > LIMITS.pageCells) throw new RangeError("too many table cells on one page");
    const content = rows.map((row) => ({
      type: "tableRow",
      content: Array.from({ length: width }, (_, i) => {
        const cell = row[i];
        const paragraphs = cell ? this.renderAll(cell.blocks, "cell", depth + 3) : [];
        return { type: "tableCell", attrs: { header: cell?.header ?? false }, content: paragraphs.length > 0 ? paragraphs : [{ type: "paragraph" }] };
      }),
    }));
    return [{ type: "table", content }];
  }

  private noteLink(link: LinkRef, outcome: "exact" | "approximate", reason?: string, preserved?: string): void {
    if (this.seenLinks.has(link)) return;
    this.seenLinks.add(link);
    this.ctx.report.add("link", outcome, { reason, preserved });
  }

  /** A paragraph holding nothing but one link to a page or attachment becomes that block. */
  private loneLink(groups: Group[]): Pm[] | null {
    const solid = groups.filter((g) => !isBlank(g));
    const only = solid[0];
    if (solid.length !== 1 || only?.kind !== "link") return null;
    const target = this.ctx.resolve(only.link.href);
    const label = clean(textOf(only.items)).trim();
    if (target.kind === "page") {
      const extra = this.linkExtras(only.link, target.fragment, only.items);
      if (label === target.title && !extra.reason) {
        this.noteLink(only.link, "exact");
        return [{ type: "pageLink", attrs: { pageId: target.id } }];
      }
      this.noteLink(only.link, "approximate", extra.reason ?? "link label differs from the page title", extra.preserved);
      return [{ type: "pageLink", attrs: { pageId: target.id } }, ...(label !== target.title && label !== "" ? [labelParagraph(label)] : []), ...(only.link.title ? [labelParagraph(only.link.title)] : [])];
    }
    if (target.kind === "attachment") {
      const extra = this.linkExtras(only.link, target.fragment, only.items);
      const file: Pm = { type: "file", attrs: { attachmentId: target.id, name: clean(target.name) || "file", size: target.size } };
      if (label === target.name && !extra.reason) {
        this.noteLink(only.link, "exact");
        return [file];
      }
      this.noteLink(only.link, "approximate", extra.reason ?? "link label differs from the file name", extra.preserved);
      return [file, ...(label !== target.name && label !== "" ? [labelParagraph(label)] : []), ...(only.link.title ? [labelParagraph(only.link.title)] : [])];
    }
    return null;
  }

  private linkExtras(link: LinkRef, fragment: string | null, items: readonly Inline[]): { reason?: string; preserved?: string } {
    if (fragment !== null) return { reason: "link fragment or query has no destination", preserved: fragment };
    if (link.title) return { reason: "link title kept as text" };
    if (items.some((i) => i.k === "text" && i.marks.length > 0)) return { reason: "formatting on the link label isn't stored" };
    return {};
  }

  private textBlock(type: "paragraph" | "heading", attrs: Record<string, unknown>, inlines: readonly Inline[], mode: Mode): Pm[] {
    const groups = grouped(inlines);
    if (type === "paragraph" && mode === "flow") {
      const lone = this.loneLink(groups);
      if (lone) return lone;
    }
    const output: Pm[] = [];
    const trailing: Pm[] = [];
    let run = new InlineRun();
    const hasAttrs = Object.keys(attrs).length > 0;
    const emit = (force = false) => {
      if (run.empty && !force) return;
      const node: Pm = { type, ...(hasAttrs ? { attrs } : {}), ...(run.empty ? {} : { content: run.nodes }) };
      output.push(node);
      run = new InlineRun();
    };
    const solidCount = groups.filter((g) => !isBlank(g)).length;
    for (const group of groups) {
      if (group.kind === "plain") {
        if (group.item.k === "text") run.text(group.item.text, group.item.marks);
        else run.atom({ type: "hardBreak" });
      } else if (group.kind === "link") {
        this.inlineLink(group, run);
      } else {
        const image = this.image(group.item, mode, solidCount === 1 && type === "paragraph");
        if (image.block) {
          if (type === "heading") {
            trailing.push(image.block);
          } else {
            emit();
            output.push(image.block);
          }
          if (image.after) run.text(image.after, []);
        } else {
          run.text(image.text, [], image.href);
          if (image.after) run.text(image.after, []);
        }
      }
    }
    emit(output.length === 0 && trailing.length === 0);
    if (type === "heading" && output.length === 0) output.push({ type, attrs });
    return [...output, ...trailing];
  }

  private image(item: Extract<Inline, { k: "image" }>, mode: Mode, alone: boolean): { block?: Pm; text: string; href: string | null; after: string } {
    const target = this.ctx.resolve(item.src);
    const alt = clean(item.alt);
    const extras = [item.title ? ` (${item.title})` : "", item.link ? ` (link: ${item.link.href})` : ""].join("");
    if (item.link) this.noteLink(item.link, "approximate", "link on an image kept as text");
    if (target.kind === "attachment" && mode === "flow") {
      const exact = alone && !item.title && !item.link;
      this.ctx.report.add("image", exact ? "exact" : "approximate", exact ? {} : { reason: alone ? "image title or link kept as text" : "image moved out of its text" });
      return { block: { type: "image", attrs: { attachmentId: target.id, alt } }, text: "", href: null, after: extras.trim() };
    }
    if (target.kind === "attachment") {
      this.ctx.report.add("image", "approximate", { reason: "tables hold only text; image kept as a reference" });
      return { text: `[image: ${alt}] (${target.path})`, href: null, after: extras };
    }
    const href = target.kind === "external" ? target.href : null;
    this.ctx.report.add("image", "approximate", { reason: target.kind === "external" ? "remote images aren't fetched" : "image file not found" });
    const shown = target.kind === "external" ? target.href : item.src;
    return { text: alt === "" ? shown : `${alt} (${shown})`, href, after: extras };
  }

  private inlineLink(group: Extract<Group, { kind: "link" }>, run: InlineRun): void {
    const { link, items } = group;
    const target = this.ctx.resolve(link.href);
    const label = clean(textOf(items));
    const writeLabel = (href: string | null) => {
      for (const item of items) {
        if (item.k === "text") run.text(item.text, item.marks, href);
        else if (item.k === "break") run.atom({ type: "hardBreak" });
      }
    };
    const title = link.title ? ` (${link.title})` : "";
    switch (target.kind) {
      case "external":
        writeLabel(target.href);
        this.noteLink(link, title ? "approximate" : "exact", title ? "link title kept as text" : undefined);
        break;
      case "page":
        run.atom({ type: "mention", attrs: { kind: "page", targetId: target.id } });
        if (label.trim() !== "" && label.trim() !== target.title) {
          run.text(" ", []);
          writeLabel(null);
        }
        this.noteLink(link, "approximate", "link to a page inside text became a mention", target.fragment ?? undefined);
        break;
      case "attachment":
        writeLabel(null);
        run.text(` (${target.path})`, []);
        this.noteLink(link, "approximate", "link to a file inside text kept as a reference", target.fragment ?? undefined);
        break;
      case "unresolved":
        writeLabel(null);
        run.text(label.trim() === "" ? target.target : ` (${target.target})`, []);
        this.noteLink(link, "approximate", "link target not found or not allowed");
        break;
    }
    if (title) run.text(title, []);
  }
}

const labelParagraph = (text: string): Pm => {
  const run = new InlineRun();
  run.text(text, []);
  return run.empty ? { type: "paragraph" } : { type: "paragraph", content: run.nodes };
};

/** Every block with an id attribute gets one from the page id and its position in the tree. */
function assignIds(doc: Pm, pageId: string): void {
  const stack: { node: Pm; path: string }[] = (doc.content ?? []).map((node, i) => ({ node, path: String(i) }));
  while (stack.length > 0) {
    const { node, path } = stack.pop()!;
    const spec = schema.nodes[node.type]?.spec.attrs;
    if (spec && "id" in spec) node.attrs = { id: idOf("b", pageId, path), ...(node.attrs ?? {}) };
    (node.content ?? []).forEach((child, i) => stack.push({ node: child, path: `${path}.${i}` }));
  }
}
