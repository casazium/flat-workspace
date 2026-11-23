import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { listBlocks, textOf, type ListEntry } from "../ir.ts";
import { LIMITS } from "../limits.ts";
import { stem } from "../paths.ts";
import { Reporter } from "../report.ts";
import { clean } from "../text.ts";
import { ReaderLimit, type Block, type FrontMatterValue, type Inline, type LinkRef, type MarkName, type ParsedPage } from "../types.ts";
import { readFrontMatter } from "./frontmatter.ts";

type Md = {
  type: string;
  children?: Md[];
  value?: string;
  depth?: number;
  ordered?: boolean | null;
  start?: number | null;
  checked?: boolean | null;
  lang?: string | null;
  meta?: string | null;
  url?: string;
  title?: string | null;
  alt?: string | null;
  identifier?: string;
  label?: string | null;
  align?: (string | null)[] | null;
  position?: { start: { line: number } };
};

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter, ["yaml"]);
/** For a file whose opening `---` block turned out not to be front matter. */
const bodyProcessor = unified().use(remarkParse).use(remarkGfm);

/** Deterministic checks for input the parser handles badly: deep containers and long delimiter runs. */
export function preCheckMarkdown(text: string): void {
  let delimiters = 0;
  let previousBlank = true;
  let depth = 0;
  let inPrefix = true;
  let blank = true;
  let blocks = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 13) {
      if (blank) delimiters = 0;
      else if (previousBlank && ++blocks > LIMITS.markdownBlocks) throw new ReaderLimit("too many blocks");
      previousBlank = blank;
      depth = 0;
      inPrefix = true;
      blank = true;
      continue;
    }
    if (c !== 32 && c !== 9) blank = false;
    if (c === 42 || c === 95 || c === 91 || c === 93) {
      if (++delimiters > LIMITS.inlineDelimiters) throw new ReaderLimit("too many emphasis or bracket delimiters in one block");
    }
    if (inPrefix) {
      const next = text.charCodeAt(i + 1);
      if (c === 62 || ((c === 45 || c === 42 || c === 43) && (next === 32 || next === 9))) {
        if (++depth > LIMITS.containerDepth) throw new ReaderLimit("containers nested too deeply");
      } else if (c !== 32 && c !== 9) {
        inPrefix = false;
      }
    }
  }
}

/** All text under a node, iteratively, for content past the depth limit. */
function nodeText(root: Md): string {
  const parts: string[] = [];
  const stack: Md[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (typeof node.value === "string") parts.push(node.value);
    if (node.alt) parts.push(node.alt);
    if (node.children) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return parts.join(" ");
}

class MarkdownReader {
  readonly report: Reporter;
  private readonly definitions = new Map<string, { node: Md; used: boolean }>();
  private readonly footnotes: Md[] = [];
  private readonly duplicates: Md[] = [];
  private expanded = 0;

  constructor(report: Reporter) {
    this.report = report;
  }

  collect(root: Md): void {
    // Document order: CommonMark says the first definition of a label wins.
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.type === "definition" && node.identifier !== undefined) {
        if (this.definitions.has(node.identifier)) this.duplicates.push(node);
        else this.definitions.set(node.identifier, { node, used: false });
      }
      if (node.children) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
    }
  }

  /** A subtree past the depth limit: its text is kept, and every node in it still counts in the report. */
  private addSubtree(root: Md): void {
    const stack = [root];
    while (stack.length > 0) {
      const node = stack.pop()!;
      const construct = node.type === "linkReference" ? "link" : node.type === "imageReference" ? "image" : node.type;
      this.report.add(construct, "approximate", { reason: "nested too deeply; kept as text", line: node.position?.start.line });
      if (node.children) for (const child of node.children) stack.push(child);
    }
  }

  private add(node: Md, outcome: "exact" | "approximate" = "exact", reason?: string, preserved?: string): void {
    this.report.add(node.type, outcome, { reason, line: node.position?.start.line, preserved });
  }

  inlines(nodes: readonly Md[], marks: readonly MarkName[], link: LinkRef | undefined, depth: number): Inline[] {
    const out: Inline[] = [];
    const withLink = <T extends Inline>(item: T): T => (link ? { ...item, link } : item);
    for (const node of nodes) {
      if (depth > LIMITS.walkDepth) {
        this.addSubtree(node);
        out.push(withLink({ k: "text", text: nodeText(node), marks: [...marks] }));
        continue;
      }
      switch (node.type) {
        case "text":
          this.add(node);
          out.push(withLink({ k: "text", text: node.value ?? "", marks: [...marks] }));
          break;
        case "strong":
        case "emphasis":
        case "delete": {
          this.add(node);
          const mark: MarkName = node.type === "strong" ? "bold" : node.type === "emphasis" ? "italic" : "strike";
          out.push(...this.inlines(node.children ?? [], marks.includes(mark) ? marks : [...marks, mark], link, depth + 1));
          break;
        }
        case "inlineCode":
          this.add(node);
          out.push(withLink({ k: "text", text: node.value ?? "", marks: [...marks, "inlineCode"] }));
          break;
        case "break":
          this.add(node);
          out.push(withLink({ k: "break" }));
          break;
        case "link":
          out.push(...this.link(node, node.url ?? "", node.title ?? null, marks, depth));
          break;
        case "linkReference": {
          const def = this.definition(node);
          if (def) out.push(...this.link(node, def.url ?? "", def.title ?? null, marks, depth));
          else {
            this.add(node, "approximate", "reference has no definition");
            out.push(...this.inlines(node.children ?? [], marks, link, depth + 1));
          }
          break;
        }
        case "image":
          out.push(withLink({ k: "image", src: node.url ?? "", alt: node.alt ?? "", title: node.title ?? null }));
          break;
        case "imageReference": {
          const def = this.definition(node);
          if (def) out.push(withLink({ k: "image", src: def.url ?? "", alt: node.alt ?? "", title: def.title ?? null }));
          else {
            this.add(node, "approximate", "reference has no definition");
            out.push(withLink({ k: "text", text: node.alt ?? "", marks: [...marks] }));
          }
          break;
        }
        case "html":
          this.add(node, "approximate", "raw HTML kept as text");
          out.push(withLink({ k: "text", text: node.value ?? "", marks: [...marks] }));
          break;
        case "footnoteReference":
          this.add(node, "approximate", "footnote kept as text");
          out.push(withLink({ k: "text", text: `[^${node.label ?? node.identifier ?? ""}]`, marks: [...marks] }));
          break;
        default:
          this.add(node, "approximate", "unknown construct kept as text");
          out.push(withLink({ k: "text", text: nodeText(node), marks: [...marks] }));
      }
    }
    return out;
  }

  private definition(node: Md): Md | undefined {
    const entry = node.identifier === undefined ? undefined : this.definitions.get(node.identifier);
    if (entry) {
      entry.used = true;
      // One long definition can be referenced thousands of times.
      this.expanded += (entry.node.url?.length ?? 0) + (entry.node.title?.length ?? 0);
      if (this.expanded > LIMITS.expandedChars) throw new ReaderLimit("references expand too far");
    }
    return entry?.node;
  }

  private link(node: Md, url: string, title: string | null, marks: readonly MarkName[], depth: number): Inline[] {
    const ref: LinkRef = { href: url, title };
    const children = this.inlines(node.children ?? [], marks, ref, depth + 1);
    return children.length > 0 ? children : [{ k: "text", text: url, marks: [...marks], link: ref }];
  }

  blocks(nodes: readonly Md[], depth: number): Block[] {
    const out: Block[] = [];
    for (const node of nodes) {
      if (depth > LIMITS.walkDepth) {
        this.addSubtree(node);
        const text = nodeText(node);
        if (text !== "") out.push({ k: "paragraph", children: [{ k: "text", text, marks: [] }] });
        continue;
      }
      out.push(...this.block(node, depth));
    }
    return out;
  }

  private block(node: Md, depth: number): Block[] {
    switch (node.type) {
      case "heading": {
        const source = node.depth ?? 1;
        this.add(node, source <= 3 ? "exact" : "approximate", source <= 3 ? undefined : `level ${source} became level 3`);
        return [{ k: "heading", level: Math.min(source, 3) as 1 | 2 | 3, children: this.inlines(node.children ?? [], [], undefined, depth + 1) }];
      }
      case "paragraph":
        this.add(node);
        return [{ k: "paragraph", children: this.inlines(node.children ?? [], [], undefined, depth + 1) }];
      case "list":
        return this.list(node, depth);
      case "blockquote":
        this.add(node);
        return [{ k: "quote", children: this.blocks(node.children ?? [], depth + 1) }];
      case "code":
        if (node.meta) this.add(node, "approximate", "code fence info after the language isn't stored", node.meta);
        else this.add(node);
        return [{ k: "code", language: node.lang ?? null, text: node.value ?? "" }];
      case "thematicBreak":
        this.add(node);
        return [{ k: "divider" }];
      case "table":
        return this.table(node, depth);
      case "html":
        this.add(node, "approximate", "raw HTML kept as text");
        return [{ k: "paragraph", children: [{ k: "text", text: node.value ?? "", marks: [] }] }];
      case "definition":
        return [];
      case "footnoteDefinition":
        this.footnotes.push(node);
        return [];
      default: {
        this.add(node, "approximate", "unknown construct kept as text");
        const text = nodeText(node);
        return text === "" ? [] : [{ k: "paragraph", children: [{ k: "text", text, marks: [] }] }];
      }
    }
  }

  private list(node: Md, depth: number): Block[] {
    const entries: ListEntry[] = (node.children ?? []).map((item) => {
      this.add(item);
      return { checked: item.checked ?? null, blocks: this.blocks(item.children ?? [], depth + 2) };
    });
    const { blocks, split } = listBlocks(entries, node.ordered === true, node.start ?? 1);
    this.add(node, split ? "approximate" : "exact", split ? "list with tasks was split or lost its numbers" : undefined);
    return blocks;
  }

  private table(node: Md, depth: number): Block[] {
    const aligned = (node.align ?? []).some((a) => a !== null);
    this.add(node, aligned ? "approximate" : "exact", aligned ? "column alignment isn't stored" : undefined);
    const rows = (node.children ?? []).map((row, r) => {
      this.add(row);
      return (row.children ?? []).map((cell) => {
        this.add(cell);
        return { header: r === 0, blocks: [{ k: "paragraph" as const, children: this.inlines(cell.children ?? [], [], undefined, depth + 3) }] };
      });
    });
    return [{ k: "table", rows }];
  }

  /** What belongs at the end of the page: footnote definitions and reference definitions nothing used. */
  tail(depth: number): Block[] {
    const out: Block[] = [];
    for (let i = 0; i < this.footnotes.length; i++) {
      const note = this.footnotes[i]!;
      this.add(note, "approximate", "footnote kept as text");
      out.push({ k: "paragraph", children: [{ k: "text", text: `[^${note.label ?? note.identifier ?? ""}]:`, marks: [] }] });
      out.push(...this.blocks(note.children ?? [], depth));
    }
    for (const { node, used } of this.definitions.values()) {
      if (used) {
        this.add(node);
      } else {
        this.add(node, "approximate", "unused reference definition kept as text");
        const title = node.title ? ` "${node.title}"` : "";
        out.push({ k: "paragraph", children: [{ k: "text", text: `[${node.label ?? node.identifier ?? ""}]: ${node.url ?? ""}${title}`, marks: [] }] });
      }
    }
    for (const node of this.duplicates) {
      this.add(node, "approximate", "repeated reference definition kept as text");
      const title = node.title ? ` "${node.title}"` : "";
      out.push({ k: "paragraph", children: [{ k: "text", text: `[${node.label ?? node.identifier ?? ""}]: ${node.url ?? ""}${title}`, marks: [] }] });
    }
    return out;
  }
}

export function readMarkdown(text: string, path: string): ParsedPage {
  preCheckMarkdown(text);
  const report = new Reporter(path);
  let root = processor.parse(text) as unknown as Md;
  let children = root.children ?? [];
  let properties = Object.create(null) as Record<string, FrontMatterValue>;
  const head: Block[] = [];
  const first = children[0];
  if (first?.type === "yaml") {
    const line = first.position?.start.line;
    const matter = readFrontMatter(first.value ?? "", report);
    if (matter.kind === "properties") {
      children = children.slice(1);
      properties = matter.properties;
      report.add("yaml", "exact", { line });
    } else if (matter.kind === "body") {
      // Not metadata: read the whole file as Markdown, so its dashes and headings mean what they say.
      report.add("yaml", "approximate", { reason: "opening block isn't a mapping; read as Markdown", line });
      root = bodyProcessor.parse(text) as unknown as Md;
      children = root.children ?? [];
    } else {
      children = children.slice(1);
      report.add("yaml", "approximate", { reason: `invalid YAML kept as code: ${matter.reason}`.slice(0, 200), line });
      head.push({ k: "code", language: "yaml", text: matter.text });
    }
  }
  const reader = new MarkdownReader(report);
  reader.collect(root);
  const blocks = [...head, ...reader.blocks(children, 1), ...reader.tail(1)];
  const titleProperty = properties["title"]?.value;
  const firstBlock = children[0]?.type === "heading" && children[0].depth === 1 ? blocks[head.length] : undefined;
  const headingTitle = firstBlock?.k === "heading" ? textOf(firstBlock.children).trim() : "";
  const title = clean(typeof titleProperty === "string" && titleProperty.trim() !== "" ? titleProperty.trim() : headingTitle || stem(path));
  return { kind: "page", path, title, properties, blocks, report: report.toItems() };
}
