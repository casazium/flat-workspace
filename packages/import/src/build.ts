import { isSafeUrl, MAX_LIST_START, schema } from "@workspace/editor";
import { blockInlines, textOf } from "./ir.ts";
import { LIMITS } from "./limits.ts";
import { namesFile } from "./paths.ts";
import { because, type Reason } from "./reasons.ts";
import type { Reporter } from "./report.ts";
import { clean, idOf } from "./text.ts";
import type { Block, Inline, LinkNote, LinkRef, MarkName, ProseMirrorJson, TableCell } from "./types.ts";

/**
 * The one place that turns reader output into a document (design section 7), so every schema restriction is
 * enforced once: marks, empty text, blocks in restricted contexts, list numbering, depth, and link mapping.
 */

export type LinkTarget =
  | { kind: "external"; href: string }
  | { kind: "page"; id: string; title: string; fragment: string | null }
  | { kind: "attachment"; id: string; name: string; size: number | null; path: string; fragment: string | null }
  | { kind: "unresolved"; target: string }
  /** The agent dialect only (agent.ts): a mention, and a link card. */
  | { kind: "mention"; mention: "user" | "page" | "date"; id: string }
  | { kind: "card"; url: string };

/**
 * Building what a model wrote (agent.ts) rather than an imported file: every block gets a new random id (the page's own
 * blocks already have the ids an import would make), a link's label never adds text (the dialect's labels are only
 * for the model to read), and an image from the web is kept only where the page already showed it.
 */
export type AgentBuild = { readonly newId: () => string; readonly keepImage: (url: string) => boolean };

export type BuildContext = { pageId: string; resolve: (href: string) => LinkTarget; report: Reporter; agent?: AgentBuild; count?: (works: boolean) => void };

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
    if (item.k === "bracket") {
      // Settled before this (brackets.ts); its ordinary text otherwise.
      groups.push(...grouped(item.ordinary));
    } else if (item.k === "image") {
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
    assignIds(doc, this.ctx.agent?.newId ?? ((path) => idOf("b", this.ctx.pageId, path)));
    return doc;
  }

  private renderAll(blocks: readonly Block[], mode: Mode, depth: number): Pm[] {
    return blocks.flatMap((b) => this.render(b, mode, depth));
  }

  /** Content for a node that must start with a paragraph (list item, todo, toggle). */
  private itemContent(blocks: readonly Block[], depth: number, construct: string): Pm[] {
    const content = this.renderAll(blocks, "flow", depth);
    if (content[0]?.type !== "paragraph") {
      if (content.length > 0) this.ctx.report.add(construct, "approximate", { reason: because("empty-first-paragraph") });
      content.unshift({ type: "paragraph" });
    }
    return content;
  }

  private flattened(block: Block, construct: string, reason: Reason): Pm[] {
    this.ctx.report.add(construct, "approximate", { reason });
    return blockInlines(block)
      .filter((line) => line.length > 0)
      .flatMap((line) => this.textBlock("paragraph", {}, line, "cell"));
  }

  private render(block: Block, mode: Mode, depth: number): Pm[] {
    if (++this.blocks > LIMITS.blocksPerPage) throw new RangeError("too many blocks");
    if (depth > LIMITS.buildDepth && block.k !== "paragraph") return this.flattened(block, "nesting", because("nesting-flattened"));
    if (mode === "cell" && block.k !== "paragraph") return this.flattened(block, "table-cell-content", because("table-cell-flattened"));
    switch (block.k) {
      case "paragraph":
        return this.textBlock("paragraph", {}, block.children, mode);
      case "heading":
        return this.textBlock("heading", { level: block.level }, block.children, mode);
      case "list": {
        const start = Math.min(Math.max(block.start, 1), MAX_LIST_START);
        if (block.ordered && start !== block.start) this.ctx.report.add("list", "approximate", { reason: because("list-numbering-changed", { start: block.start }) });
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
        const icon = block.k === "callout" && block.icon !== undefined ? { attrs: { icon: block.icon } } : {};
        return [{ type: block.k, ...icon, content: content.length > 0 ? content : [{ type: "paragraph" }] }];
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
      this.ctx.report.add("table", "skipped", { reason: because("table-empty") });
      return [];
    }
    if (width * rows.length > LIMITS.tableCells) {
      return this.flattened({ k: "table", rows: rows as TableCell[][] }, "table", because("table-too-large"));
    }
    // Counted with padding, before anything is allocated: short rows in a wide table are the expensive case.
    this.cells += width * rows.length;
    if (this.cells > LIMITS.pageCells) throw new RangeError("too many table cells on one page");
    const content = rows.map((row) => ({
      type: "tableRow",
      content: Array.from({ length: width }, (_, i) => {
        const cell = row[i];
        const paragraphs = cell ? this.renderAll(cell.blocks, "cell", depth + 3) : [];
        const attrs = cell?.align ? { header: cell.header, align: cell.align } : { header: cell?.header ?? false };
        return { type: "tableCell", attrs, content: paragraphs.length > 0 ? paragraphs : [{ type: "paragraph" }] };
      }),
    }));
    return [{ type: "table", content }];
  }

  private target(link: LinkRef): LinkTarget {
    return link.target ?? this.ctx.resolve(link.href);
  }

  /** A link to a page works. One to an address in the import that isn't there doesn't; an address elsewhere isn't counted. */
  private countLink(link: LinkRef, target: LinkTarget): void {
    if (this.seenLinks.has(link)) return;
    if (target.kind === "page") this.ctx.count?.(true);
    else if (target.kind === "unresolved" && !/^(?:[a-z][a-z0-9+.-]*:|www\.|#|\/\/|$)/i.test(target.target) && !namesFile(target.target)) this.ctx.count?.(false);
  }

  private noteLink(link: LinkRef, outcome: "exact" | "approximate", reason?: Reason, preserved?: string): void {
    if (this.seenLinks.has(link)) return;
    this.seenLinks.add(link);
    this.ctx.report.add("link", outcome, { reason, preserved });
  }

  /** A paragraph holding nothing but one link to a page or attachment becomes that block. */
  private loneLink(groups: Group[]): Pm[] | null {
    const solid = groups.filter((g) => !isBlank(g));
    const only = solid[0];
    if (solid.length !== 1 || only?.kind !== "link") return null;
    const target = this.target(only.link);
    if (target.kind === "page") this.countLink(only.link, target);
    const label = clean(textOf(only.items)).trim();
    if (target.kind === "card") {
      this.noteLink(only.link, "exact");
      // A label that is the address, or none (which reads as the link's own address), is no title. The label isn't
      // trimmed: a title's spaces are its own.
      const whole = clean(textOf(only.items));
      const title = whole === "" || whole === target.url || whole === only.link.href ? null : whole;
      return [{ type: "linkCard", attrs: { url: target.url, title } }];
    }
    if (this.ctx.agent && (target.kind === "page" || target.kind === "attachment")) {
      this.noteLink(only.link, "exact");
      return [target.kind === "page" ? { type: "pageLink", attrs: { pageId: target.id } } : { type: "file", attrs: { attachmentId: target.id, name: clean(target.name) || "file", size: target.size } }];
    }
    if (target.kind === "page") {
      const extra = this.linkExtras(only.link, target.fragment, only.items);
      if (label === target.title && !extra.reason) {
        this.noteLink(only.link, "exact");
        return [{ type: "pageLink", attrs: { pageId: target.id } }];
      }
      this.noteLink(only.link, "approximate", extra.reason ?? because("link-label-not-title"), extra.preserved);
      return [{ type: "pageLink", attrs: { pageId: target.id } }, ...(label !== target.title && label !== "" ? [labelParagraph(label)] : []), ...(only.link.title ? [labelParagraph(only.link.title)] : [])];
    }
    if (target.kind === "attachment") {
      const extra = this.linkExtras(only.link, target.fragment, only.items);
      const file: Pm = { type: "file", attrs: { attachmentId: target.id, name: clean(target.name) || "file", size: target.size } };
      if (label === target.name && !extra.reason) {
        this.noteLink(only.link, "exact");
        return [file];
      }
      this.noteLink(only.link, "approximate", extra.reason ?? because("link-label-not-file"), extra.preserved);
      return [file, ...(label !== target.name && label !== "" ? [labelParagraph(label)] : []), ...(only.link.title ? [labelParagraph(only.link.title)] : [])];
    }
    return null;
  }

  private linkExtras(link: LinkRef, fragment: string | null, items: readonly Inline[]): Partial<LinkNote> {
    if (link.note) return link.note;
    if (fragment !== null) return { reason: because("link-fragment"), preserved: fragment };
    if (link.title) return { reason: because("link-title") };
    if (items.some((i) => i.k === "text" && i.marks.length > 0)) return { reason: because("link-label-formatting") };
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
    const target = item.target ?? this.ctx.resolve(item.src);
    const alt = clean(item.alt);
    const extras = [item.title ? ` (${item.title})` : "", item.link ? ` (link: ${item.link.href})` : ""].join("");
    if (item.link) {
      const to = this.target(item.link);
      if (to.kind === "page") this.ctx.count?.(false);
      else this.countLink(item.link, to);
      this.noteLink(item.link, "approximate", because("image-link"), item.link.href);
    }
    // An image on the web is kept as a URL image, which loads from its host with no referrer (M4 PR 5); never mailto.
    const found = target.kind === "external" && /^https?:/i.test(target.href) ? target.href : null;
    // A model can't make a page load an address it chose (where page text could ride along): only one already shown.
    const web = found !== null && this.ctx.agent && !this.ctx.agent.keepImage(found) ? null : found;
    if (found !== null && web === null) {
      this.ctx.report.add("image", "approximate", { reason: because("image-not-kept") });
      return { text: alt === "" ? found : alt, href: found, after: extras.trim() };
    }
    if ((target.kind === "attachment" || web !== null) && mode === "flow") {
      const exact = alone && !item.title && !item.link && !item.note;
      this.ctx.report.add("image", exact ? "exact" : "approximate", exact ? {} : { reason: item.note?.reason ?? (alone ? because("image-title") : because("image-moved")) });
      const attrs = target.kind === "attachment" ? { attachmentId: target.id, alt } : { url: web, alt };
      return { block: { type: "image", attrs }, text: "", href: null, after: extras.trim() };
    }
    if (target.kind === "attachment") {
      this.ctx.report.add("image", "approximate", { reason: because("image-in-table") });
      return { text: `[image: ${alt}] (${target.path})`, href: null, after: extras };
    }
    const href = target.kind === "external" ? target.href : null;
    this.ctx.report.add("image", "approximate", { reason: web !== null ? because("image-in-table") : target.kind === "external" ? because("image-remote") : because("image-missing") });
    const shown = target.kind === "external" ? target.href : item.src;
    return { text: alt === "" ? shown : `${alt} (${shown})`, href, after: extras };
  }

  private inlineLink(group: Extract<Group, { kind: "link" }>, run: InlineRun): void {
    const { link, items } = group;
    const target = this.target(link);
    this.countLink(link, target);
    const label = clean(textOf(items));
    const writeLabel = (href: string | null) => {
      for (const item of items) {
        if (item.k === "text") run.text(item.text, item.marks, href);
        else if (item.k === "break") run.atom({ type: "hardBreak" });
      }
    };
    const title = link.title ? ` (${link.title})` : "";
    switch (target.kind) {
      case "mention":
        run.atom({ type: "mention", attrs: { kind: target.mention, targetId: target.id } });
        this.noteLink(link, "exact");
        break;
      case "card":
        writeLabel(target.url);
        this.noteLink(link, "exact");
        break;
      case "external":
        writeLabel(target.href);
        this.noteLink(link, title ? "approximate" : "exact", title ? because("link-title") : undefined);
        break;
      case "page": {
        run.atom({ type: "mention", attrs: { kind: "page", targetId: target.id } });
        if (this.ctx.agent) {
          this.noteLink(link, "exact");
          break;
        }
        const relabelled = label.trim() !== "" && label.trim() !== target.title;
        if (relabelled) {
          run.text(" ", []);
          writeLabel(null);
        }
        // A mention shows the page's title, so a link whose text is that title, to the whole page, loses nothing.
        const extra = this.linkExtras(link, target.fragment, items);
        if (!relabelled && label.trim() !== "" && !extra.reason) this.noteLink(link, "exact");
        else this.noteLink(link, "approximate", extra.reason ?? because("link-became-mention"), extra.preserved);
        break;
      }
      case "attachment":
        writeLabel(null);
        if (this.ctx.agent) {
          this.noteLink(link, "approximate", because("link-file-reference"));
          break;
        }
        run.text(` (${target.path})`, []);
        this.noteLink(link, "approximate", because("link-file-reference"), target.fragment ?? undefined);
        break;
      case "unresolved":
        writeLabel(null);
        if (!this.ctx.agent || label.trim() === "") run.text(label.trim() === "" ? target.target : ` (${target.target})`, []);
        this.noteLink(link, "approximate", because("link-unresolved"), target.target);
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

/** Every block with an id attribute gets one: from the page id and its position in the tree, or a new one. */
function assignIds(doc: Pm, idAt: (path: string) => string): void {
  const stack: { node: Pm; path: string }[] = (doc.content ?? []).map((node, i) => ({ node, path: String(i) }));
  while (stack.length > 0) {
    const { node, path } = stack.pop()!;
    const spec = schema.nodes[node.type]?.spec.attrs;
    if (spec && "id" in spec) node.attrs = { id: idAt(path), ...(node.attrs ?? {}) };
    (node.content ?? []).forEach((child, i) => stack.push({ node: child, path: `${path}.${i}` }));
  }
}
