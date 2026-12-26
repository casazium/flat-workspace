import { because, type Reason } from "../reasons.ts";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { listBlocks, textOf, type ListEntry } from "../ir.ts";
import { LIMITS } from "../limits.ts";
import { stem } from "../paths.ts";
import { Reporter } from "../report.ts";
import { clean } from "../text.ts";
import { ReaderLimit, type Block, type FrontMatterValue, type Inline, type LinkRef, type MarkName, type ParsedPage, type TableCell } from "../types.ts";
import { coverMath, type CoveredMath } from "./math.ts";
import { Signs, withoutHiddenBlocks, type SignNode } from "./signs.ts";
import { readFrontMatter } from "./frontmatter.ts";
import { htmlFragmentBlocks } from "./html.ts";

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
  position?: SignNode["position"];
  cut?: boolean;
  piece?: boolean;
  run?: number;
  sign?: SignNode["sign"];
};

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter, ["yaml"]);
/** For a file whose opening `---` block turned out not to be front matter. */
const bodyProcessor = unified().use(remarkParse).use(remarkGfm);

const decoded = new Map<string, string>();
/** For one page. */
function decodeReferences(): (reference: string) => string | null {
  // Each unknown one costs a parse, so one page may ask only so many.
  let left = 500;
  return (reference) => {
    if (!decoded.has(reference) && left-- <= 0) return null;
    return decodeReference(reference);
  };
}
/** What a character reference stands for, asked of the parser itself, once each. */
function decodeReference(reference: string): string {
  let value = decoded.get(reference);
  if (value === undefined) {
    value = nodeText(bodyProcessor.parse(`x${reference}x`) as unknown as Md).slice(1, -1);
    if (decoded.size < 5_000) decoded.set(reference, value);
  }
  return value;
}

/** Inline HTML tags that pair up around Markdown text and mean a mark, as the HTML reader reads them. */
const HTML_MARKS: Record<string, MarkName> = { b: "bold", strong: "bold", i: "italic", em: "italic", u: "underline", s: "strike", del: "strike", strike: "strike", code: "inlineCode" };
const OPEN_TAG = /^<([a-z][a-z0-9]*)(?:\s[^<>]*)?>$/i;
/** HTML containers whose content can be Markdown, between an opening and a closing tag on lines of their own. */
const CONTAINER_OPEN = /^<(details|aside|blockquote|div|section)\b[^<>]*>/i;
const CLOSE_TAG = /^<\/([a-z][a-z0-9]*)\s*>$/i;

/**
 * GitHub's alert syntax: a quote whose first line is `[!NOTE]` and the like becomes a callout with the kind's icon
 * (M4 PR 5). The kinds are the five GitHub documents; anything else stays a quote.
 */
export const ALERT_ICONS: Record<string, string> = { NOTE: "ℹ️", TIP: "💡", IMPORTANT: "❗", WARNING: "⚠️", CAUTION: "🛑" };
const ALERT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i;
/**
 * The agent dialect's quotes (packages/export's markdown.ts): GitHub's alerts, `[!TOGGLE]`, and `[!CALLOUT]` with any
 * icon or none. Only for what a model wrote; the import screen never reads them.
 */
const AGENT_MARKER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION|TOGGLE|CALLOUT)(?: ([^\s\]]+))?\][ \t]*(?:\r?\n|$)/i;

/** Callouts with a title, a fold or another common kind: `[!tip] Read this`, `[!info]-`. The icon is the nearest of the five. */
const TITLED = /^\[!([a-z][a-z0-9_-]{0,40})\]([-+]?)[ \t]*/i;
const CALLOUT_KINDS: Record<string, keyof typeof ALERT_ICONS> = {
  NOTE: "NOTE", INFO: "NOTE", ABSTRACT: "NOTE", SUMMARY: "NOTE", TLDR: "NOTE", TODO: "NOTE", QUESTION: "NOTE", HELP: "NOTE", FAQ: "NOTE", EXAMPLE: "NOTE", QUOTE: "NOTE", CITE: "NOTE",
  TIP: "TIP", HINT: "TIP", SUCCESS: "TIP", CHECK: "TIP", DONE: "TIP",
  IMPORTANT: "IMPORTANT",
  WARNING: "WARNING", ATTENTION: "WARNING",
  CAUTION: "CAUTION", DANGER: "CAUTION", ERROR: "CAUTION", BUG: "CAUTION", FAILURE: "CAUTION", FAIL: "CAUTION", MISSING: "CAUTION",
};

/** The longest callout icon the dialect carries, as packages/export writes them. */
export const ICON_MAX = 64;
/** A callout icon from the dialect, or null for one that is empty, too long or holds control characters. */
const decodeIcon = (icon: string): string | null => {
  let value = icon;
  try {
    value = decodeURIComponent(icon);
  } catch {
    // Not percent-encoding: the icon as written.
  }
  return value !== "" && value.length <= ICON_MAX && !/[\u0000-\u001f\u007f-\u009f]/.test(value) ? value : null;
};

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
function nodeText(root: Md, math: CoveredMath | null = null): string {
  const parts: string[] = [];
  const stack: Md[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (typeof node.value === "string") parts.push(math === null ? node.value : math.restore(node));
    if (node.alt) parts.push(node.alt);
    if (node.children) for (let i = node.children.length - 1; i >= 0; i--) stack.push(node.children[i]!);
  }
  return parts.join(" ");
}

class MarkdownReader {
  readonly report: Reporter;
  /** The text being read when it is the agent dialect, for its quotes' markers; null for people's own files. */
  private readonly agentSource: string | null;
  private readonly definitions = new Map<string, { node: Md; used: boolean }>();
  private readonly footnotes: Md[] = [];
  /** Footnote numbers, in the order the text first refers to them. */
  private readonly noteNumbers = new Map<string, number>();
  private readonly duplicates: Md[] = [];
  private expanded = 0;
  /** Signs CommonMark doesn't know; none in the dialect, where they are text. */
  private readonly signs: Signs | null;
  /** Math covered while the page was parsed, to put back. */
  private readonly math: CoveredMath | null;
  private hiddenNotes = 0;

  constructor(report: Reporter, agentSource: string | null = null, signs: Signs | null = null, math: CoveredMath | null = null) {
    this.math = math;
    this.signs = signs;
    this.report = report;
    this.agentSource = agentSource;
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
      this.report.add(construct, "approximate", { reason: because("kept-as-text-too-deep"), line: node.position?.start.line });
      if (node.children) for (const child of node.children) stack.push(child);
    }
  }

  private add(node: Md, outcome: "exact" | "approximate" = "exact", reason?: Reason, preserved?: string): void {
    this.report.add(node.type, outcome, { reason, line: node.position?.start.line, preserved });
  }

  inlines(from: readonly Md[], marks: readonly MarkName[], link: LinkRef | undefined, depth: number): Inline[] {
    const nodes = this.split(from);
    const out: Inline[] = [];
    const withLink = <T extends Inline>(item: T): T => (link ? { ...item, link } : item);
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if (depth > LIMITS.walkDepth) {
        this.addSubtree(node);
        out.push(withLink({ k: "text", text: nodeText(node, this.math), marks: [...marks] }));
        continue;
      }
      if (node.type === "html") {
        i = this.inlineHtml(nodes, i, out, marks, link, depth);
        continue;
      }
      switch (node.type) {
        case "sign:hidden":
          this.hiddenNotes++;
          this.report.add("hidden-note", "skipped", { reason: because("hidden-note"), line: node.position?.start.line });
          break;
        case "sign:highlight":
          this.report.add("mark", "approximate", { reason: because("highlight-as-bold"), line: node.position?.start.line });
          out.push(...this.inlines(node.children ?? [], marks.includes("bold") ? marks : [...marks, "bold"], link, depth + 1));
          break;
        case "sign:link": {
          const ordinary = this.inlines(node.children ?? [], marks, link, depth);
          // Inside another link's words, it can't be a link of its own.
          if (link !== undefined) {
            this.report.add("link", "approximate", { reason: because("bracket-link-not-read"), line: node.position?.start.line, preserved: `[[${node.sign!.raw}]]` });
            out.push(...ordinary);
          } else {
            out.push({ k: "bracket", raw: node.sign!.raw, embed: node.sign!.embed, ordinary, line: node.position?.start.line });
          }
          break;
        }
        case "text":
          if (!node.piece) this.add(node);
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
          // GitHub makes links of bare addresses twice: while parsing, which gives the link a place in the source, and
          // again in the decoded text afterwards, which doesn't. The second finds only addresses the writer escaped,
          // so in the dialect those stay text, as written; a model's bare address is a link.
          if (this.agentSource !== null && node.position === undefined) {
            this.add(node);
            out.push(...this.inlines(node.children ?? [], marks, link, depth + 1));
          } else {
            out.push(...this.link(node, node.url ?? "", node.title ?? null, marks, depth));
          }
          break;
        case "linkReference": {
          const def = this.definition(node);
          if (def) out.push(...this.link(node, def.url ?? "", def.title ?? null, marks, depth));
          else {
            this.add(node, "approximate", because("reference-undefined"));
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
            this.add(node, "approximate", because("reference-undefined"));
            out.push(withLink({ k: "text", text: node.alt ?? "", marks: [...marks] }));
          }
          break;
        }
        case "footnoteReference": {
          // GFM reads `[^x]` as a reference only when a definition of x exists, so every one has a note.
          const id = node.identifier ?? "";
          this.add(node);
          if (!this.noteNumbers.has(id)) this.noteNumbers.set(id, this.noteNumbers.size + 1);
          out.push(withLink({ k: "text", text: `[${this.noteNumbers.get(id)!}]`, marks: [...marks] }));
          break;
        }
        default:
          this.add(node, "approximate", because("unknown-construct"));
          out.push(withLink({ k: "text", text: nodeText(node, this.math), marks: [...marks] }));
      }
    }
    return out;
  }

  /** Nodes with the signs among them as nodes of their own (signs.ts). */
  private split(nodes: readonly Md[]): readonly Md[] {
    const cut = this.signs === null ? nodes : this.signs.split(nodes);
    // Math goes back as soon as a text is cut: after this, a text's words may be sliced away from its place.
    const math = this.math;
    return math === null ? cut : cut.map((n) => (n.type === "text" ? { ...n, value: math.restore(n) } : n));
  }

  /**
   * One inline HTML node at `nodes[i]`, and its closing tag when it opens a mark: returns the index of the last node
   * used. `<br>` is a line break, `<img>` an image, `<b>…</b>` and the other mark tags a mark over the Markdown
   * between them. Anything else is kept as text, as before.
   */
  private inlineHtml(nodes: readonly Md[], i: number, out: Inline[], marks: readonly MarkName[], link: LinkRef | undefined, depth: number): number {
    const node = nodes[i]!;
    const value = (node.value ?? "").trim();
    const withLink = <T extends Inline>(item: T): T => (link ? { ...item, link } : item);
    if (/^<br\s*\/?>$/i.test(value)) {
      this.add(node);
      out.push(withLink({ k: "break" }));
      return i;
    }
    if (/^<img\b[^<>]*>$/i.test(value)) {
      const sub = new Reporter(this.report.file);
      const blocks = htmlFragmentBlocks(value, sub, depth + 1);
      const only = blocks.length === 1 && blocks[0]!.k === "paragraph" ? blocks[0]!.children : null;
      if (only && only.every((item) => item.k === "image")) {
        this.addFrom(node, sub);
        out.push(...only.map(withLink));
        return i;
      }
    }
    const open = OPEN_TAG.exec(value);
    const mark = open ? HTML_MARKS[open[1]!.toLowerCase()] : undefined;
    if (open && mark) {
      const tag = open[1]!.toLowerCase();
      let level = 0;
      for (let j = i + 1; j < nodes.length; j++) {
        const other = nodes[j]!;
        if (other.type !== "html") continue;
        const text = (other.value ?? "").trim();
        if (OPEN_TAG.exec(text)?.[1]!.toLowerCase() === tag) level++;
        else if (CLOSE_TAG.exec(text)?.[1]!.toLowerCase() === tag && level-- === 0) {
          this.add(node);
          this.add(other);
          out.push(...this.inlines(nodes.slice(i + 1, j), marks.includes(mark) ? marks : [...marks, mark], link, depth + 1));
          return j;
        }
      }
    }
    this.add(node, "approximate", because("raw-html"));
    out.push(withLink({ k: "text", text: node.value ?? "", marks: [...marks] }));
    return i;
  }

  /** Counts an HTML node as exact when the HTML reader read all of it exactly; otherwise reports what it changed. */
  private addFrom(node: Md, sub: Reporter): void {
    const items = sub.toItems().filter((item) => item.outcome !== "exact");
    if (items.length === 0) {
      this.add(node);
      return;
    }
    this.add(node, "approximate", because("raw-html-changed"));
    const line = node.position?.start.line;
    this.report.merge(items.map((item) => ({ ...item, sampleLines: line === undefined ? [] : [line] })));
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
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i]!;
      if (node.type === "html" && depth <= LIMITS.walkDepth) {
        const end = this.htmlContainer(nodes, i, out, depth);
        if (end !== null) {
          i = end;
          continue;
        }
      }
      if (depth > LIMITS.walkDepth) {
        this.addSubtree(node);
        const text = nodeText(node, this.math);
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
        this.add(node, source <= 3 ? "exact" : "approximate", source <= 3 ? undefined : because("heading-level", { level: source }));
        const hidden = this.hiddenNotes;
        const children = this.inlines(node.children ?? [], [], undefined, depth + 1);
        if (this.hiddenNotes > hidden && children.every((i) => i.k === "text" && i.text.trim() === "")) return [];
        return [{ k: "heading", level: Math.min(source, 3) as 1 | 2 | 3, children }];
      }
      case "paragraph": {
        this.add(node);
        const hidden = this.hiddenNotes;
        const children = this.inlines(node.children ?? [], [], undefined, depth + 1);
        // A paragraph that was only a hidden note goes with it.
        if (this.hiddenNotes > hidden && children.every((i) => i.k === "text" && i.text.trim() === "")) return [];
        return [{ k: "paragraph", children }];
      }
      case "list":
        return this.list(node, depth);
      case "blockquote":
        return this.quote(node, depth);
      case "code":
        if (node.meta) this.add(node, "approximate", because("code-fence-info"), node.meta);
        else this.add(node);
        return [{ k: "code", language: node.lang ?? null, text: node.value ?? "" }];
      case "thematicBreak":
        this.add(node);
        return [{ k: "divider" }];
      case "table":
        return this.table(node, depth);
      case "html": {
        const sub = new Reporter(this.report.file);
        const blocks = htmlFragmentBlocks(node.value ?? "", sub, depth + 1);
        this.addFrom(node, sub);
        return blocks;
      }
      case "definition":
        return [];
      case "footnoteDefinition":
        this.footnotes.push(node);
        return [];
      default: {
        this.add(node, "approximate", because("unknown-construct"));
        const text = nodeText(node, this.math);
        return text === "" ? [] : [{ k: "paragraph", children: [{ k: "text", text, marks: [] }] }];
      }
    }
  }

  /**
   * An HTML block that opens a container and leaves it open, with Markdown before its closing tag, as GitHub pages
   * write `<details>`: the Markdown between is read as Markdown, into the container. Returns the index of the
   * closing tag, or null when `nodes[i]` isn't such an opening.
   */
  private htmlContainer(nodes: readonly Md[], i: number, out: Block[], depth: number): number | null {
    const value = (nodes[i]!.value ?? "").trim();
    const tag = CONTAINER_OPEN.exec(value)?.[1]?.toLowerCase();
    if (tag === undefined || new RegExp(`</${tag}\\s*>`, "i").test(value)) return null;
    const close = new RegExp(`^</${tag}\\s*>$`, "i");
    const open = new RegExp(`^<${tag}\\b`, "i");
    let level = 0;
    for (let j = i + 1; j < nodes.length; j++) {
      const other = nodes[j]!;
      if (other.type !== "html") continue;
      const text = (other.value ?? "").trim();
      if (open.test(text) && !new RegExp(`</${tag}\\s*>`, "i").test(text)) level++;
      else if (close.test(text) && level-- === 0) {
        const sub = new Reporter(this.report.file);
        const outer = htmlFragmentBlocks(`${value}</${tag}>`, sub, depth + 1);
        this.addFrom(nodes[i]!, sub);
        this.add(other);
        const inner = this.blocks(nodes.slice(i + 1, j), depth + 1);
        const last = outer.at(-1);
        if (last && (last.k === "toggle" || last.k === "callout" || last.k === "quote")) last.children.push(...inner);
        else outer.push(...inner);
        out.push(...outer);
        return j;
      }
    }
    return null;
  }

  /** A quote, or a callout when it starts with an alert marker such as `[!NOTE]` (and in the agent dialect, a toggle). */
  private quote(node: Md, depth: number): Block[] {
    const opening = node.children?.[0];
    // Cut before the marker is taken off: a text's place in the source says where its signs are.
    const first = opening?.type === "paragraph" && opening.children ? { ...opening, children: [...this.split(opening.children)] } : opening;
    const lead = first?.type === "paragraph" ? first.children?.[0] : undefined;
    const found = lead?.type === "text" ? (this.agentSource === null ? ALERT : AGENT_MARKER).exec(lead.value ?? "") : null;
    // `[!note] **Words**`: the marker's text ends there, but its line doesn't.
    const next = first?.children?.[1];
    const alert = found && this.agentSource === null && !found[0].endsWith("\n") && next !== undefined && next.type !== "break" ? null : found;
    if (!alert && this.agentSource === null && first && lead?.type === "text") {
      const titled = this.titledCallout(node, first, lead, depth);
      if (titled !== null) return titled;
    }
    this.add(node);
    // In the dialect, a marker counts only as written: `\[!NOTE]` is the text "[!NOTE]", as escaping says.
    // A bare address in the line splits its text after parsing, losing the text's place: the paragraph starts there too.
    const literal = this.agentSource === null || this.agentSource[(lead?.position ?? first?.position)?.start.offset ?? -1] === "[";
    if (!alert || !first || !lead || !literal) {
      // The paragraph as cut above: its signs are found once.
      return [{ k: "quote", children: this.blocks([...(first ? [first] : []), ...(node.children ?? []).slice(1)], depth + 1) }];
    }
    const rest = (lead.value ?? "").slice(alert[0].length);
    const firstChildren = [...(rest === "" ? [] : [{ ...lead, value: rest }]), ...(first.children ?? []).slice(1)];
    // A soft break right after the marker is part of the marker line.
    if (firstChildren[0]?.type === "break") firstChildren.shift();
    const children = [...(firstChildren.length > 0 ? [{ ...first, children: firstChildren }] : []), ...(node.children ?? []).slice(1)];
    const kind = alert[1]!.toUpperCase();
    const blocks = this.blocks(children, depth + 1);
    if (kind === "TOGGLE") return [{ k: "toggle", children: blocks }];
    if (kind === "CALLOUT") {
      const icon = alert[2] === undefined ? null : decodeIcon(alert[2]);
      return [icon === null ? { k: "callout", children: blocks } : { k: "callout", icon, children: blocks }];
    }
    return [{ k: "callout", icon: ALERT_ICONS[kind]!, children: blocks }];
  }

  /** A callout whose marker has a title, a fold or a kind beyond the five; null for a quote with no marker. */
  private titledCallout(node: Md, first: Md, lead: Md, depth: number): Block[] | null {
    const marker = TITLED.exec(lead.value ?? "");
    if (!marker) return null;
    const kind = CALLOUT_KINDS[marker[1]!.toUpperCase()];
    if (kind === undefined) {
      this.report.add("callout", "approximate", { reason: because("callout-unknown"), line: node.position?.start.line, preserved: marker[0].trim() });
      return null;
    }
    // The title is the rest of the marker's line, whatever is in it; the text starts on the next.
    const title: Md[] = [];
    const rest: Md[] = [];
    let titleDone = false;
    for (const [i, child] of (first.children ?? []).entries()) {
      const value = child.type === "text" ? (child.value ?? "").slice(i === 0 ? marker[0].length : 0) : null;
      if (titleDone) rest.push(child);
      else if (child.type === "break") titleDone = true;
      else if (value === null) title.push(child);
      else {
        const end = /\r?\n/.exec(value);
        const words = end ? value.slice(0, end.index) : value;
        if (words !== "") title.push({ ...child, value: words, cut: true });
        if (end) {
          titleDone = true;
          const after = value.slice(end.index + end[0].length);
          if (after !== "") rest.push({ ...child, value: after, cut: true, ...(words === "" ? {} : { piece: true }) });
        }
      }
    }
    const heading = this.inlines(title, ["bold"], undefined, depth + 2);
    const titled = heading.some((i) => i.k !== "text" || i.text.trim() !== "");
    if (titled || marker[2] !== "") this.add(node, "approximate", because("callout-title"));
    else this.add(node);
    const body = [...(rest.length > 0 ? [{ ...first, children: rest }] : []), ...(node.children ?? []).slice(1)];
    return [{ k: "callout", icon: ALERT_ICONS[kind]!, children: [...(titled ? [{ k: "paragraph" as const, children: heading }] : []), ...this.blocks(body, depth + 1)] }];
  }

  private list(node: Md, depth: number): Block[] {
    const entries: ListEntry[] = (node.children ?? []).map((item) => {
      this.add(item);
      const empty = this.emptyTask(item);
      if (empty !== null) return { checked: empty, blocks: [{ k: "paragraph", children: [] }, ...this.blocks((item.children ?? []).slice(1), depth + 2)] };
      return { checked: item.checked ?? null, blocks: this.blocks(item.children ?? [], depth + 2) };
    });
    const { blocks, split } = listBlocks(entries, node.ordered === true, node.start ?? 1);
    this.add(node, split ? "approximate" : "exact", split ? because("list-split") : undefined);
    return blocks;
  }

  /**
   * In the dialect, a task with nothing in it: GitHub needs text after the box, so `- [ ]` alone is a list item whose
   * text is "[ ]". Only as written: `- \[ ]` is the text.
   */
  private emptyTask(item: Md): boolean | null {
    if (this.agentSource === null || (item.checked !== null && item.checked !== undefined)) return null;
    const first = item.children?.[0];
    const only = first?.type === "paragraph" && first.children?.length === 1 ? first.children[0] : undefined;
    const box = only?.type === "text" ? /^\[([ xX])\]$/.exec(only.value ?? "") : null;
    if (!box || this.agentSource[(only?.position ?? first?.position)?.start.offset ?? -1] !== "[") return null;
    return box[1] !== " ";
  }

  private table(node: Md, depth: number): Block[] {
    this.add(node);
    const aligns = node.align ?? [];
    const rows = (node.children ?? []).map((row, r) => {
      this.add(row);
      return (row.children ?? []).map((cell, c) => {
        this.add(cell);
        const align = aligns[c];
        const blocks: Block[] = [{ k: "paragraph" as const, children: this.inlines(cell.children ?? [], [], undefined, depth + 3) }];
        const cellOut: TableCell = align === "left" || align === "center" || align === "right" ? { header: r === 0, blocks, align } : { header: r === 0, blocks };
        return cellOut;
      });
    });
    return [{ k: "table", rows }];
  }

  /**
   * Footnotes as a "Notes" heading and a numbered list, in the order the text first refers to them, so each `[n]` in
   * the text is item n (M4 PR 5). A definition nothing refers to comes after, numbered on, and is reported.
   * Definitions are read after the text, and a note can refer to a later one, so numbering continues as they're read.
   */
  private notes(depth: number): Block[] {
    if (this.footnotes.length === 0) return [];
    const byId = new Map<string, Md>();
    for (const note of this.footnotes) if (!byId.has(note.identifier ?? "")) byId.set(note.identifier ?? "", note);
    const items: Block[][] = [];
    const done = new Set<string>();
    const read = (id: string, note: Md) => {
      done.add(id);
      items.push(this.blocks(note.children ?? [], depth + 2));
    };
    // Reading a note can number a later one, so walk the numbers as they grow.
    for (let n = 1; n <= this.noteNumbers.size; n++) {
      const id = [...this.noteNumbers].find(([, number]) => number === n)![0];
      const note = byId.get(id);
      if (note) {
        this.add(note);
        read(id, note);
      }
    }
    for (const note of this.footnotes) {
      const id = note.identifier ?? "";
      if (done.has(id)) {
        if (byId.get(id) !== note) {
          this.add(note, "approximate", because("definition-repeated"));
          items.push(this.blocks(note.children ?? [], depth + 2));
        }
        continue;
      }
      this.add(note, "approximate", because("footnote-unused"));
      read(id, note);
    }
    return [{ k: "heading", level: 2, children: [{ k: "text", text: "Notes", marks: [] }] }, { k: "list", ordered: true, start: 1, items }];
  }

  /** What belongs at the end of the page: footnotes, and reference definitions nothing used. */
  tail(depth: number): Block[] {
    const out: Block[] = [];
    out.push(...this.notes(depth));
    for (const { node, used } of this.definitions.values()) {
      if (used) {
        this.add(node);
      } else {
        this.add(node, "approximate", because("definition-unused"));
        const title = node.title ? ` "${node.title}"` : "";
        out.push({ k: "paragraph", children: [{ k: "text", text: `[${node.label ?? node.identifier ?? ""}]: ${node.url ?? ""}${title}`, marks: [] }] });
      }
    }
    for (const node of this.duplicates) {
      this.add(node, "approximate", because("definition-repeated"));
      const title = node.title ? ` "${node.title}"` : "";
      out.push({ k: "paragraph", children: [{ k: "text", text: `[${node.label ?? node.identifier ?? ""}]: ${node.url ?? ""}${title}`, marks: [] }] });
    }
    return out;
  }
}

/** `plain` reads only CommonMark and GFM, without the signs signs.ts adds; the tests compare the two. */
export function readMarkdown(source: string, path: string, plain = false): ParsedPage {
  preCheckMarkdown(source);
  const report = new Reporter(path);
  let text = source;
  let root = processor.parse(text) as unknown as Md;
  const hidden = plain ? null : withoutHiddenBlocks(text, root);
  if (hidden !== null) {
    text = hidden.text;
    root = processor.parse(text) as unknown as Md;
    for (const line of hidden.at) report.add("hidden-note", "skipped", { reason: because("hidden-note"), line });
  }
  let math = plain ? null : coverMath(text, root, (page) => processor.parse(page) as unknown as Md);
  const uncovered = text;
  if (math !== null) {
    text = math.text;
    root = math.root as Md;
  }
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
      report.add("yaml", "approximate", { reason: because("yaml-not-mapping"), line });
      root = bodyProcessor.parse(uncovered) as unknown as Md;
      math = plain ? null : coverMath(uncovered, root, (page) => bodyProcessor.parse(page) as unknown as Md);
      text = math?.text ?? uncovered;
      root = (math?.root as Md | undefined) ?? root;
      children = root.children ?? [];
    } else {
      children = children.slice(1);
      report.add("yaml", "approximate", { reason: because("yaml-invalid", { message: matter.reason }), line });
      head.push({ k: "code", language: "yaml", text: matter.text });
    }
  }
  const signs = plain ? null : new Signs(text, root, decodeReferences(), math?.places);
  const reader = new MarkdownReader(report, null, signs, math);
  reader.collect(root);
  const blocks = [...head, ...reader.blocks(children, 1), ...reader.tail(1)];
  signs?.finish(report);
  const titleProperty = properties["title"]?.value;
  const firstBlock = children[0]?.type === "heading" && children[0].depth === 1 ? blocks[head.length] : undefined;
  const headingTitle = firstBlock?.k === "heading" ? textOf(firstBlock.children).trim() : "";
  const title = clean(typeof titleProperty === "string" && titleProperty.trim() !== "" ? titleProperty.trim() : headingTitle || stem(path));
  return { kind: "page", path, title, properties, blocks, report: report.toItems() };
}

/**
 * A model's Markdown in the agent dialect, as blocks: no front matter (a page's text starting with `---` is a divider),
 * and the dialect's quotes. Its links are left for whoever builds the document to resolve (agent.ts).
 */
export function readAgentBlocks(text: string, report: Reporter): Block[] {
  preCheckMarkdown(text);
  const root = bodyProcessor.parse(text) as unknown as Md;
  const reader = new MarkdownReader(report, text);
  reader.collect(root);
  return [...reader.blocks(root.children ?? [], 1), ...reader.tail(1)];
}
