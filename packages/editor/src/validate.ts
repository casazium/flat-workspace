import type { Node as PMNode } from "prosemirror-model";
import { HEADING_LEVELS, MAX_LIST_START, MENTION_KINDS, schema, TABLE_ALIGNS } from "./schema.ts";
import { isSafeUrl, isWebUrl } from "./url.ts";

export { isSafeUrl, isWebUrl };

export class DocumentError extends Error {
  override name = "DocumentError";
}

/** Non-empty and not only whitespace: used for ids that other systems anchor to. */
const nonBlank = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const nullOrString = (v: unknown): boolean => v === null || typeof v === "string";
const nullOrCount = (v: unknown): boolean => v === null || (Number.isSafeInteger(v) && (v as number) >= 0);

/** Deepest node nesting accepted below the doc node. Checked on the raw JSON, before ProseMirror recurses. */
export const MAX_DEPTH = 100;

/**
 * Reject over-deep documents iteratively. ProseMirror's nodeFromJSON and our checkNode are recursive,
 * so without this a hostile document (say 20,000 nested quotes) overflows the stack.
 */
export function checkDepth(json: object, startDepth = 0): void {
  const stack: [unknown, number][] = [[json, startDepth]];
  while (stack.length > 0) {
    const [value, depth] = stack.pop() as [unknown, number];
    if (depth > MAX_DEPTH) throw new DocumentError(`document nesting deeper than ${MAX_DEPTH} levels`);
    const content = (value as { content?: unknown } | null)?.content;
    if (Array.isArray(content)) for (const child of content) stack.push([child, depth + 1]);
  }
}

/**
 * The rules for one node on its own: attribute values, marks and text. Shared by parseDoc and by
 * incremental validators that check only the nodes an edit touched. Content (children, table widths)
 * and page-wide rules (unique ids) are checked by the caller.
 */
export function checkNodeLocal(node: PMNode, at = node.type.name): void {
  const { attrs } = node;
  if ("id" in attrs && attrs["id"] !== null && !nonBlank(attrs["id"])) {
    throw new DocumentError(`${at}: id must be a non-blank string or null`);
  }

  switch (node.type.name) {
    case "heading":
      if (!(HEADING_LEVELS as readonly unknown[]).includes(attrs["level"])) {
        throw new DocumentError(`${at}: level must be one of ${HEADING_LEVELS.join(", ")}`);
      }
      break;
    case "orderedList":
      if (!Number.isSafeInteger(attrs["start"]) || (attrs["start"] as number) < 1 || (attrs["start"] as number) > MAX_LIST_START) {
        throw new DocumentError(`${at}: start must be an integer from 1 to ${MAX_LIST_START}`);
      }
      break;
    case "todo":
      if (typeof attrs["checked"] !== "boolean") throw new DocumentError(`${at}: checked must be a boolean`);
      break;
    case "image":
      if (attrs["url"] !== null && attrs["url"] !== undefined) {
        if (attrs["attachmentId"] !== null && attrs["attachmentId"] !== undefined) throw new DocumentError(`${at}: an image has an attachmentId or a url, not both`);
        if (!isWebUrl(attrs["url"])) throw new DocumentError(`${at}: url must be an http or https URL`);
      } else if (!nonBlank(attrs["attachmentId"])) {
        throw new DocumentError(`${at}: attachmentId is required, or a url for an image from the web`);
      }
      if (typeof attrs["alt"] !== "string") throw new DocumentError(`${at}: alt must be a string`);
      if (!nullOrCount(attrs["width"])) throw new DocumentError(`${at}: width must be null or a non-negative integer`);
      break;
    case "file":
      if (!nonBlank(attrs["attachmentId"])) throw new DocumentError(`${at}: attachmentId is required`);
      if (!nonBlank(attrs["name"])) throw new DocumentError(`${at}: name is required`);
      if (!nullOrCount(attrs["size"])) throw new DocumentError(`${at}: size must be null or a non-negative integer`);
      break;
    case "callout":
      if (!nullOrString(attrs["icon"])) throw new DocumentError(`${at}: icon must be null or a string`);
      break;
    case "code":
      if (!nullOrString(attrs["language"])) throw new DocumentError(`${at}: language must be null or a string`);
      break;
    case "tableCell":
      if (typeof attrs["header"] !== "boolean") throw new DocumentError(`${at}: header must be a boolean`);
      if (attrs["align"] !== null && !(TABLE_ALIGNS as readonly unknown[]).includes(attrs["align"])) {
        throw new DocumentError(`${at}: align must be null, left, center or right`);
      }
      break;
    case "text":
      if (!(node.text as string).isWellFormed()) throw new DocumentError(`${at}: text must be well-formed UTF-16 (no lone surrogates)`);
      break;
    case "pageLink":
      if (!nonBlank(attrs["pageId"])) throw new DocumentError(`${at}: pageId is required`);
      break;
    case "linkCard":
      if (!isSafeUrl(attrs["url"])) throw new DocumentError(`${at}: url must be an http, https or mailto URL`);
      if (!nullOrString(attrs["title"])) throw new DocumentError(`${at}: title must be null or a string`);
      break;
    case "mention":
      if (!(MENTION_KINDS as readonly unknown[]).includes(attrs["kind"])) {
        throw new DocumentError(`${at}: kind must be one of ${MENTION_KINDS.join(", ")}`);
      }
      if (!nonBlank(attrs["targetId"])) throw new DocumentError(`${at}: targetId is required`);
      break;
  }

  for (const mark of node.marks) {
    if (mark.type.name === "link" && !isSafeUrl(mark.attrs["href"])) {
      throw new DocumentError(`${at}: link href must be an http, https or mailto URL`);
    }
  }
  // y-prosemirror stores inline atoms (mentions, hard breaks) without their marks, so marks on them would be
  // silently lost on save. Refuse them instead of losing data.
  if (node.isInline && !node.isText && node.marks.length > 0) {
    throw new DocumentError(`${at}: marks aren't allowed on ${node.type.name} (they can't be stored)`);
  }
}

/** Every row of a table must have the same number of cells. */
export function checkTableWidths(rowCellCounts: readonly number[], at = "table"): void {
  const width = rowCellCounts[0];
  rowCellCounts.forEach((count, index) => {
    if (count !== width) throw new DocumentError(`${at}: row ${index} has ${count} cells, expected ${width} (rows must be the same width)`);
  });
}

/**
 * `unevenTables`: take tables whose rows differ in width. Only for a page as a device has it: when two people change one
 * table at once, it is uneven there until the page service's mended one arrives (decision 0205).
 */
export type ParseOptions = { unevenTables?: boolean };

function checkNode(node: PMNode, path: string, seenIds: Set<string>, options: ParseOptions): void {
  const at = `${path} (${node.type.name})`;
  checkNodeLocal(node, at);
  const id = node.attrs["id"];
  if (typeof id === "string") {
    if (seenIds.has(id)) throw new DocumentError(`${at}: duplicate block id "${id}"`);
    seenIds.add(id);
  }
  if (node.type.name === "table" && options.unevenTables !== true) {
    const counts: number[] = [];
    node.forEach((row) => counts.push(row.childCount));
    checkTableWidths(counts, at);
  }
  node.forEach((child, _offset, index) => checkNode(child, `${path}/${index}`, seenIds, options));
}

/**
 * Parse and validate a stored document. Throws DocumentError on anything the editor must never load:
 * unknown node types, invalid nesting, nesting deeper than MAX_DEPTH, unsafe URLs, bad attributes,
 * ragged tables, malformed UTF-16 text or duplicate block ids.
 */
export function parseDoc(json: unknown, options: ParseOptions = {}): PMNode {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new DocumentError("document must be a JSON object");
  }
  checkDepth(json);
  let doc: PMNode;
  try {
    doc = schema.nodeFromJSON(json);
    doc.check();
  } catch (error) {
    throw new DocumentError(`invalid document: ${(error as Error).message}`);
  }
  if (doc.type !== schema.topNodeType) throw new DocumentError(`top node must be doc, got ${doc.type.name}`);
  checkNode(doc, "doc", new Set(), options);
  return doc;
}
