import { Schema, type Node as PMNode } from "prosemirror-model";
import { schema } from "./schema.ts";
import { checkDepth, checkNodeLocal, DocumentError } from "./validate.ts";

/**
 * The format of a comment's body (M5 plan, "Comments: storage"): paragraphs of text with the page schema's marks,
 * mentions and line breaks, and nothing else. Its specs are the page schema's own, so a comment and a page agree on
 * what a mention or a link is, and the same rules check both. Stored as this schema's JSON in Postgres, never as the
 * editor library's output.
 */
export const commentSchema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { ...schema.spec.nodes.get("paragraph")!, attrs: {} },
    text: schema.spec.nodes.get("text")!,
    mention: schema.spec.nodes.get("mention")!,
    hardBreak: schema.spec.nodes.get("hardBreak")!,
  },
  marks: schema.spec.marks,
});

/** The most characters a comment holds, counting a mention or a line break as one. */
export const MAX_COMMENT_CHARS = 10_000;
/** The most paragraphs, so a comment of empty lines can't be stored either. */
export const MAX_COMMENT_PARAGRAPHS = 200;

/** A comment's length: its text, with each mention and line break counted once. */
export function commentLength(doc: PMNode): number {
  let length = 0;
  doc.descendants((node) => {
    if (node.isText) length += (node.text as string).length;
    else if (node.isInline) length += 1;
    return true;
  });
  return length;
}

/** A comment's text on one line, mentions as `@` and their target, for excerpts and for the quote of a reply. */
export function commentText(doc: PMNode, name: (kind: string, targetId: string) => string = (_k, id) => id): string {
  const paragraphs: string[] = [];
  doc.forEach((paragraph) => {
    let line = "";
    paragraph.forEach((node) => {
      if (node.isText) line += node.text as string;
      else if (node.type.name === "mention") line += `@${name(String(node.attrs["kind"]), String(node.attrs["targetId"]))}`;
      else line += " ";
    });
    paragraphs.push(line.trim());
  });
  return paragraphs.filter((p) => p !== "").join(" ");
}

/** The user ids a comment mentions, in order, each once. */
export function commentMentions(doc: PMNode): string[] {
  const ids: string[] = [];
  doc.descendants((node) => {
    if (node.type.name === "mention" && node.attrs["kind"] === "user" && !ids.includes(node.attrs["targetId"] as string)) ids.push(node.attrs["targetId"] as string);
    return true;
  });
  return ids;
}

/**
 * Parse and check a stored or uploaded comment body. Throws DocumentError for anything else: another schema's nodes,
 * unsafe links, bad mentions, malformed text, nothing but whitespace, or more than MAX_COMMENT_CHARS.
 */
export function parseComment(json: unknown): PMNode {
  if (json === null || typeof json !== "object" || Array.isArray(json)) throw new DocumentError("comment must be a JSON object");
  checkDepth(json);
  let doc: PMNode;
  try {
    doc = commentSchema.nodeFromJSON(json);
    doc.check();
  } catch (error) {
    throw new DocumentError(`invalid comment: ${(error as Error).message}`);
  }
  if (doc.type !== commentSchema.topNodeType) throw new DocumentError(`top node must be doc, got ${doc.type.name}`);
  if (doc.childCount > MAX_COMMENT_PARAGRAPHS) throw new DocumentError(`a comment has at most ${MAX_COMMENT_PARAGRAPHS} paragraphs`);
  doc.descendants((node, _pos, _parent, index) => {
    checkNodeLocal(node, `${node.type.name} ${index}`);
    return true;
  });
  const length = commentLength(doc);
  if (length > MAX_COMMENT_CHARS) throw new DocumentError(`a comment has at most ${MAX_COMMENT_CHARS} characters`);
  if (commentText(doc) === "") throw new DocumentError("a comment can't be empty");
  return doc;
}

/** A stretch of a comment's plain text that stands for a mention: from its "@" to the end of the name shown. */
export type DraftMention = { from: number; to: number; kind: "user" | "page" | "date"; targetId: string };

/**
 * A comment body from plain text, a paragraph per line, for a composer without formatting. `mentions`: the stretches
 * of the text that are mentions, in order; one that runs over a line's end, or into the one before, stays text.
 */
export function commentFromText(text: string, mentions: readonly DraftMention[] = []): PMNode {
  const paragraphs: PMNode[] = [];
  let start = 0;
  // Split by hand, so that positions in `text` still mean something when its lines end in \r\n.
  for (const line of text.split(/\r\n?|\n/)) {
    const end = start + line.length;
    const content: PMNode[] = [];
    let at = start;
    const upTo = (to: number) => {
      if (to > at) content.push(commentSchema.text(text.slice(at, to)));
    };
    for (const m of mentions) {
      if (m.from < at || m.to > end || m.to <= m.from) continue;
      upTo(m.from);
      content.push(commentSchema.node("mention", { kind: m.kind, targetId: m.targetId }));
      at = m.to;
    }
    upTo(end);
    paragraphs.push(commentSchema.node("paragraph", null, content));
    start = end + (text.startsWith("\r\n", end) ? 2 : 1);
  }
  return commentSchema.node("doc", null, paragraphs);
}

/** A comment as plain text with its mentions marked, which `commentFromText` turns back into it, without its formatting. */
export function commentToText(doc: PMNode, name: (kind: string, targetId: string) => string): { text: string; mentions: DraftMention[] } {
  let text = "";
  const mentions: DraftMention[] = [];
  doc.forEach((paragraph, _offset, index) => {
    if (index > 0) text += "\n";
    paragraph.forEach((node) => {
      if (node.isText) text += node.text as string;
      else if (node.type.name === "mention") {
        const [kind, targetId] = [node.attrs["kind"] as DraftMention["kind"], node.attrs["targetId"] as string];
        const from = text.length;
        text += `@${name(kind, targetId)}`;
        mentions.push({ from, to: text.length, kind, targetId });
      } else text += "\n";
    });
  });
  return { text, mentions };
}
