import { DocBuilder, safeHref, type LinkTarget } from "./build.ts";
import { readAgentBlocks } from "./readers/markdown.ts";
import { Reporter } from "./report.ts";
import type { ProseMirrorJson, ReportItem } from "./types.ts";

/**
 * What a model wrote, in the agent dialect (packages/export's markdown.ts), as blocks for a page
 * (docs/design/m6-ai-mcp.md, "Markdown, both ways"). People's own files never come here: the import screen reads
 * them as before, so this changes no import and no fidelity score.
 *
 * Everything the text names is checked against what the person may use, through `AgentLookup`: a mention of someone
 * who isn't a member, a page they can't read or an attachment that isn't the page's comes back as its label, as text.
 * A model can't make an attachment, and an image from the web stays an image only where the page already showed it.
 */
export type AgentLookup = {
  /** A page's title, when this person may read it; null otherwise. */
  readonly page: (id: string) => string | null;
  /** Whether this is someone this person may mention: a member of the workspace. */
  readonly user: (id: string) => boolean;
  /** One of this page's own attachments, or null. */
  readonly attachment: (id: string) => { readonly name: string; readonly size: number | null } | null;
  /** Whether the page already shows an image from this address. */
  readonly image: (url: string) => boolean;
};

export type AgentRead = {
  /** The blocks, each with a new random id. Never empty: no text gives one empty paragraph. */
  readonly blocks: ProseMirrorJson[];
  /** What wasn't kept as written, for the model and the person to read. */
  readonly changed: ReportItem[];
};

/**
 * Report items that are how the dialect is meant to read, not changes to what the model wrote: a list of tasks and
 * items is split into tasks and lists, and an item or toggle starting with something other than text gets an empty
 * first line, as in the editor.
 */
const EXPECTED = new Set(["list-split", "empty-first-paragraph"]);

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** A new block id, as the editor makes them: "b_" and 16 random base64url characters (96 bits). */
export function newBlockId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let id = "b_";
  for (const byte of bytes) id += ALPHABET[byte & 63];
  return id;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A day that exists. A month or day out of range makes an invalid Date, which toISOString would throw on. */
const isDate = (value: string) => {
  if (!DATE.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
};

const decoded = (part: string): string | null => {
  try {
    const value = decodeURIComponent(part);
    return value.trim() === "" ? null : value;
  } catch {
    return null;
  }
};

/** A link in the dialect, or an ordinary one, as what it names. */
export function agentTarget(href: string, lookup: AgentLookup): LinkTarget {
  const unresolved: LinkTarget = { kind: "unresolved", target: href };
  if (href.startsWith("fw-mention:")) {
    const [kind, ...rest] = href.slice("fw-mention:".length).split("/");
    const id = decoded(rest.join("/"));
    if (id === null) return unresolved;
    if (kind === "user") return lookup.user(id) ? { kind: "mention", mention: "user", id } : unresolved;
    if (kind === "page") return lookup.page(id) !== null ? { kind: "mention", mention: "page", id } : unresolved;
    if (kind === "date") return isDate(id) ? { kind: "mention", mention: "date", id } : unresolved;
    return unresolved;
  }
  if (href.startsWith("fw-page:")) {
    const id = decoded(href.slice("fw-page:".length));
    const title = id === null ? null : lookup.page(id);
    return id === null || title === null ? unresolved : { kind: "page", id, title, fragment: null };
  }
  if (href.startsWith("fw-file:")) {
    const id = decoded(href.slice("fw-file:".length));
    const file = id === null ? null : lookup.attachment(id);
    return id === null || file === null ? unresolved : { kind: "attachment", id, name: file.name, size: file.size, path: file.name, fragment: null };
  }
  if (href.startsWith("fw-card:")) {
    // safeHref gives only http, https or mailto addresses, as a card's must be.
    const url = safeHref(href.slice("fw-card:".length));
    return url === null ? unresolved : { kind: "card", url };
  }
  const url = safeHref(href);
  return url === null ? unresolved : { kind: "external", href: url };
}

/**
 * Reads a model's Markdown. Throws `ReaderLimit` for text past the importer's limits (deep nesting, runaway
 * delimiters), and RangeError for more blocks or table cells than a page takes.
 */
export function readAgentMarkdown(text: string, lookup: AgentLookup): AgentRead {
  const report = new Reporter("agent");
  const blocks = readAgentBlocks(text, report);
  const doc = new DocBuilder({
    pageId: "agent",
    resolve: (href) => agentTarget(href, lookup),
    report,
    agent: { newId: newBlockId, keepImage: lookup.image },
  }).build(blocks);
  return { blocks: doc.content ?? [], changed: report.toItems().filter((item) => item.outcome !== "exact" && !EXPECTED.has(String(item.code))) };
}
