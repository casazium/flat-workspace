import { parseDoc } from "@workspace/editor";
import type { ExportAttachment, ExportPage } from "@workspace/export/workspace";
import { newBlockId } from "../agent.ts";
import { DocBuilder, safeHref, type LinkTarget } from "../build.ts";
import { readAgentBlocks } from "../readers/markdown.ts";
import { Reporter } from "../report.ts";
import type { ProseMirrorJson } from "../types.ts";

/**
 * A page whose Markdown someone edited after the export (docs/design/workspace-export.md, "Page text"): its text is read
 * from the Markdown, as the writer's export dialect wrote it, and what that can't hold is named. Relative links to the
 * export's pages and files are taken back as what they were: alone in a paragraph, a page link or a file; inside text,
 * a mention of the page. Mentions of people stay only for people the export names; dates as written.
 *
 * Blocks that didn't change keep their ids, and everything inside them, from `_exact`: a comment anchored to an
 * unchanged block stays where it was.
 */

export type EditedContext = {
  /** Each page's Markdown file, by page id. */
  readonly paths: ReadonlyMap<string, string>;
  readonly pages: ReadonlyMap<string, ExportPage>;
  readonly fileIds: ReadonlySet<string>;
  readonly files: readonly { readonly attachment: ExportAttachment; readonly path: string }[];
  readonly people: ReadonlySet<string>;
};

export type Edited = { readonly doc: ProseMirrorJson | null; readonly lost: readonly string[]; readonly problem: string | null };

/** Front matter, which `_exact` holds as the page's own: its text is all that's read. */
export function withoutFrontMatter(text: string): string {
  const normal = text.replace(/^\uFEFF/, "").replaceAll("\r\n", "\n");
  if (!normal.startsWith("---\n")) return normal;
  const end = normal.indexOf("\n---\n", 3);
  if (end === -1) return normal.endsWith("\n---") ? "" : normal;
  return normal.slice(end + 5);
}

/** A link's address from the page at `from`, as a path in the archive; null when it leaves it or isn't relative. */
export function resolvePath(from: string, address: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(address) || address.startsWith("/") || address.startsWith("#")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(address.split("#")[0]!);
  } catch {
    return null;
  }
  const parts = from.split("/").slice(0, -1);
  for (const part of decoded.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/").normalize("NFC");
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (v: string) => DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

/** A block without ids anywhere in it, keys in order, to compare with what `_exact` held. */
function canonical(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(canonical);
  if (typeof node !== "object" || node === null) return node;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(node).sort()) {
    const v = (node as Record<string, unknown>)[k];
    if (k === "attrs" && typeof v === "object" && v !== null) {
      const { id: _id, ...rest } = v as Record<string, unknown>;
      out[k] = canonical(rest);
    } else out[k] = canonical(v);
  }
  return out;
}

/** A block as our schema writes it, without ids, for comparing; null if it isn't one. */
function shape(block: unknown): string | null {
  try {
    const [normal] = (parseDoc({ type: "doc", content: [block] }).toJSON() as { content: unknown[] }).content;
    return JSON.stringify(canonical(normal));
  } catch {
    return null;
  }
}

/** The new blocks, each block that matches one of `_exact`'s in order taking that block whole, ids and all. */
export function keepIds(blocks: readonly ProseMirrorJson[], exact: unknown): ProseMirrorJson[] {
  const old = (exact as { content?: ProseMirrorJson[] } | null)?.content ?? [];
  // Each shape's old positions, in order, and how far along each has been used: linear, however the blocks differ.
  const byShape = new Map<string, { at: number[]; next: number }>();
  old.forEach((block, i) => {
    const key = shape(block);
    if (key === null) return;
    const entry = byShape.get(key) ?? { at: [], next: 0 };
    entry.at.push(i);
    byShape.set(key, entry);
  });
  let at = 0;
  return blocks.map((block) => {
    const key = shape(block);
    const entry = key === null ? undefined : byShape.get(key);
    if (entry === undefined) return block;
    while (entry.next < entry.at.length && entry.at[entry.next]! < at) entry.next += 1;
    if (entry.next === entry.at.length) return block;
    const i = entry.at[entry.next]!;
    entry.next += 1;
    at = i + 1;
    return old[i]!;
  });
}

/** Every path a link can reach, built once per context however many pages are read with it. */
const targetsOf = new WeakMap<EditedContext, Map<string, LinkTarget>>();
function linkTargets(ctx: EditedContext): Map<string, LinkTarget> {
  const known = targetsOf.get(ctx);
  if (known !== undefined) return known;
  const byPath = new Map<string, LinkTarget>();
  for (const [id, p] of ctx.paths) {
    const page = ctx.pages.get(id);
    if (page !== undefined) byPath.set(p.normalize("NFC"), { kind: "page", id, title: page.title, fragment: null });
  }
  for (const { attachment, path: p } of ctx.files) {
    if (ctx.fileIds.has(attachment.id)) byPath.set(p.normalize("NFC"), { kind: "attachment", id: attachment.id, name: attachment.name, size: attachment.size, path: p, fragment: null });
  }
  targetsOf.set(ctx, byPath);
  return byPath;
}

export function readEdited(text: string, path: string, exact: unknown, ctx: EditedContext): Edited {
  const byPath = linkTargets(ctx);
  const resolve = (href: string): LinkTarget => {
    const local = resolvePath(path, href);
    if (local !== null) return byPath.get(local) ?? { kind: "unresolved", target: href };
    if (href.startsWith("fw-mention:")) {
      const [kind, ...rest] = href.slice("fw-mention:".length).split("/");
      let id: string;
      try {
        id = decodeURIComponent(rest.join("/"));
      } catch {
        return { kind: "unresolved", target: href };
      }
      if (kind === "user" && ctx.people.has(id)) return { kind: "mention", mention: "user", id };
      if (kind === "date" && isDate(id)) return { kind: "mention", mention: "date", id };
      return { kind: "unresolved", target: href };
    }
    if (href.startsWith("fw-card:")) {
      const url = safeHref(href.slice("fw-card:".length));
      return url === null ? { kind: "unresolved", target: href } : { kind: "card", url };
    }
    const url = safeHref(href);
    return url === null ? { kind: "unresolved", target: href } : { kind: "external", href: url };
  };
  try {
    const report = new Reporter(path);
    const blocks = readAgentBlocks(withoutFrontMatter(text), report);
    const built = new DocBuilder({ pageId: "edited", resolve, report, agent: { newId: newBlockId, keepImage: () => false } }).build(blocks);
    const doc = { type: "doc", content: keepIds(built.content ?? [], exact) };
    parseDoc(doc);
    const lost = [...new Set(report.toItems().filter((i) => i.outcome !== "exact" && !["list-split", "empty-first-paragraph"].includes(String(i.code))).map((i) => String(i.reason ?? i.code)))];
    return { doc, lost, problem: null };
  } catch (e) {
    return { doc: null, lost: [], problem: e instanceof Error ? e.message : "unreadable" };
  }
}
