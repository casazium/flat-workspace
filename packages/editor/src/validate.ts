import type { Node as PMNode } from "prosemirror-model";
import { HEADING_LEVELS, MENTION_KINDS, schema } from "./schema.ts";

export class DocumentError extends Error {
  override name = "DocumentError";
}

const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** True for absolute http, https and mailto URLs. Rejects javascript:, data:, relative and malformed URLs. */
export function isSafeUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() !== value || value === "") return false;
  try {
    return SAFE_PROTOCOLS.has(new URL(value).protocol);
  } catch {
    return false;
  }
}

const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.length > 0;

function checkNode(node: PMNode, path: string, seenIds: Set<string>): void {
  const { attrs } = node;
  const at = `${path} (${node.type.name})`;

  if ("id" in attrs && attrs["id"] !== null) {
    if (!nonEmpty(attrs["id"])) throw new DocumentError(`${at}: id must be a non-empty string or null`);
    if (seenIds.has(attrs["id"])) throw new DocumentError(`${at}: duplicate block id "${attrs["id"]}"`);
    seenIds.add(attrs["id"]);
  }

  switch (node.type.name) {
    case "heading":
      if (!(HEADING_LEVELS as readonly unknown[]).includes(attrs["level"])) {
        throw new DocumentError(`${at}: level must be one of ${HEADING_LEVELS.join(", ")}`);
      }
      break;
    case "orderedList":
      if (!Number.isInteger(attrs["start"]) || (attrs["start"] as number) < 1) {
        throw new DocumentError(`${at}: start must be a positive integer`);
      }
      break;
    case "todo":
      if (typeof attrs["checked"] !== "boolean") throw new DocumentError(`${at}: checked must be a boolean`);
      break;
    case "image":
    case "file":
      if (!nonEmpty(attrs["attachmentId"])) throw new DocumentError(`${at}: attachmentId is required`);
      if (node.type.name === "file" && !nonEmpty(attrs["name"])) throw new DocumentError(`${at}: name is required`);
      break;
    case "pageLink":
      if (!nonEmpty(attrs["pageId"])) throw new DocumentError(`${at}: pageId is required`);
      break;
    case "linkCard":
      if (!isSafeUrl(attrs["url"])) throw new DocumentError(`${at}: url must be an http, https or mailto URL`);
      break;
    case "mention":
      if (!(MENTION_KINDS as readonly unknown[]).includes(attrs["kind"])) {
        throw new DocumentError(`${at}: kind must be one of ${MENTION_KINDS.join(", ")}`);
      }
      if (!nonEmpty(attrs["targetId"])) throw new DocumentError(`${at}: targetId is required`);
      break;
  }

  for (const mark of node.marks) {
    if (mark.type.name === "link" && !isSafeUrl(mark.attrs["href"])) {
      throw new DocumentError(`${at}: link href must be an http, https or mailto URL`);
    }
  }

  node.forEach((child, _offset, index) => checkNode(child, `${path}/${index}`, seenIds));
}

/**
 * Parse and validate a stored document. Throws DocumentError on anything the editor must never load:
 * unknown node types, invalid nesting, unsafe URLs, bad attributes or duplicate block ids.
 */
export function parseDoc(json: unknown): PMNode {
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    throw new DocumentError("document must be a JSON object");
  }
  let doc: PMNode;
  try {
    doc = schema.nodeFromJSON(json);
    doc.check();
  } catch (error) {
    throw new DocumentError(`invalid document: ${(error as Error).message}`);
  }
  if (doc.type !== schema.topNodeType) throw new DocumentError(`top node must be doc, got ${doc.type.name}`);
  checkNode(doc, "doc", new Set());
  return doc;
}
