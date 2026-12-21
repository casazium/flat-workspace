import type { Node as PMNode } from "prosemirror-model";
import { absolutePositionToRelativePosition, initProseMirrorDoc, relativePositionToAbsolutePosition } from "y-prosemirror";
import * as Y from "yjs";
import { schema } from "./schema.ts";
import { BODY } from "./yjs.ts";

/**
 * Comment anchors without an editor (docs/design/workspace-export.md, "Comments and people"). A thread on a range of
 * text is stored as two Yjs relative positions in the page's body, base64-encoded, as the editor makes them
 * (tiptap/comments.ts, `anchorFromSelection`). An export writes the range as offsets within its block instead, which
 * mean something outside this one Y.Doc; an import encodes them again against the body it writes.
 *
 * An offset counts ProseMirror positions within the block's content: a character of text is one, and so is anything
 * inline that isn't text (a mention, a line break), as the editor's search for a thread's quote counts them.
 */

export type BlockRange = { readonly blockId: string; readonly start: number; readonly end: number };
export type EncodedAnchor = { readonly start: string; readonly end: string };

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
};
const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

type Mapping = Map<Y.AbstractType<unknown>, PMNode | PMNode[]>;
type Bound = { type: Y.XmlFragment; doc: PMNode; mapping: Mapping };

function bind(ydoc: Y.Doc): Bound {
  const type = ydoc.getXmlFragment(BODY);
  const { doc, mapping } = initProseMirrorDoc(type, schema) as { doc: PMNode; mapping: Mapping };
  return { type, doc, mapping };
}

/** The first block with this id, in document order, and where it starts. */
function blockWithId(doc: PMNode, id: string): { pos: number; node: PMNode } | null {
  let found: { pos: number; node: PMNode } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (node.attrs["id"] === id) {
      found = { pos, node };
      return false;
    }
    return true;
  });
  return found;
}

/**
 * Anchors for ranges in the body as `ydoc` holds it, one for each range: null where no text block has that id, or the
 * range is empty or doesn't fit inside the block's content. The anchors name items of this Y.Doc, so they hold for the
 * body stored from it (an update keeps its items' ids), and for nothing else.
 */
export function anchorsAt(ydoc: Y.Doc, ranges: readonly BlockRange[]): (EncodedAnchor | null)[] {
  if (ranges.length === 0) return [];
  const { type, doc, mapping } = bind(ydoc);
  const encode = (pos: number) => toBase64(Y.encodeRelativePosition(absolutePositionToRelativePosition(pos, type, mapping as never)));
  return ranges.map((r) => {
    const block = blockWithId(doc, r.blockId);
    if (block === null || !block.node.isTextblock) return null;
    if (!Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end) || r.start < 0 || r.end <= r.start || r.end > block.node.content.size) return null;
    return { start: encode(block.pos + 1 + r.start), end: encode(block.pos + 1 + r.end) };
  });
}

/**
 * Where anchors are in the body now, as offsets in the block that holds them: null for an anchor that doesn't decode,
 * whose text was deleted, that collapsed, or whose ends are no longer in one text block. What the editor would show
 * on its quote alone is left to the editor.
 */
export function rangesOf(ydoc: Y.Doc, anchors: readonly EncodedAnchor[]): (BlockRange | null)[] {
  if (anchors.length === 0) return [];
  const { type, doc, mapping } = bind(ydoc);
  const decode = (anchor: string): number | null => {
    try {
      return relativePositionToAbsolutePosition(ydoc, type, Y.decodeRelativePosition(fromBase64(anchor)), mapping as never);
    } catch {
      return null;
    }
  };
  return anchors.map((a) => {
    const from = decode(a.start);
    const to = decode(a.end);
    if (from === null || to === null || to <= from || to > doc.content.size) return null;
    const $from = doc.resolve(from);
    const $to = doc.resolve(to);
    const parent = $from.parent;
    if (parent !== $to.parent || !parent.isTextblock) return null;
    const id = parent.attrs["id"];
    if (typeof id !== "string" || id === "") return null;
    const start = $from.start();
    return { blockId: id, start: from - start, end: to - start };
  });
}
