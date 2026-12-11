import type { Node as PMNode } from "prosemirror-model";
import { prosemirrorToYXmlFragment, updateYFragment, yXmlFragmentToProsemirror } from "y-prosemirror";
import * as Y from "yjs";
import { schema } from "./schema.ts";
import { DocumentError, parseDoc } from "./validate.ts";

/**
 * A page body is one Y.Doc holding our ProseMirror schema in an XmlFragment named "body".
 * This is the stored format (CLAUDE.md); editors bind to it through y-prosemirror or their own Yjs binding.
 */
export const BODY = "body";

/** Validate JSON in our schema and load it into a new Y.Doc. */
export function jsonToYDoc(json: unknown): Y.Doc {
  return docToYDoc(parseDoc(json));
}

/** Load an already-validated document into a new Y.Doc. */
export function docToYDoc(doc: PMNode): Y.Doc {
  const ydoc = new Y.Doc();
  prosemirrorToYXmlFragment(doc, ydoc.getXmlFragment(BODY));
  return ydoc;
}

/** A brand-new page: one empty paragraph. */
export const emptyDoc = (): PMNode => schema.node("doc", null, [schema.node("paragraph")]);

/**
 * Read the page body back out of a Y.Doc and validate it. Updates from other clients are untrusted,
 * so the result goes through parseDoc like any stored document. An empty body reads as a new page.
 */
export function yDocToDoc(ydoc: Y.Doc): PMNode {
  const fragment = ydoc.getXmlFragment(BODY);
  if (fragment.length === 0) return emptyDoc();
  let node: PMNode;
  try {
    node = yXmlFragmentToProsemirror(schema, fragment);
  } catch (error) {
    throw new DocumentError(`invalid Yjs body: ${(error as Error).message}`);
  }
  return parseDoc(node.toJSON());
}

/** Encode the whole document as one Yjs update (what the server stores as a snapshot). */
export const encodeDoc = (ydoc: Y.Doc): Uint8Array => Y.encodeStateAsUpdate(ydoc);

/** Rebuild a Y.Doc from one or more stored updates. Throws DocumentError on bytes that aren't a Yjs update, or on updates whose earlier history is missing. */
export function decodeDoc(...updates: Uint8Array[]): Y.Doc {
  if (updates.length === 0) throw new DocumentError("at least one update is required");
  const ydoc = new Y.Doc();
  for (const update of updates) {
    if (!(update instanceof Uint8Array) || update.length === 0) throw new DocumentError("update must be non-empty bytes");
    try {
      Y.applyUpdate(ydoc, update);
    } catch (error) {
      throw new DocumentError(`invalid Yjs update: ${(error as Error).message}`);
    }
  }
  // Yjs parks structs and deletes whose dependencies haven't arrived. If any remain, an earlier update is
  // missing and the body would read as incomplete (often as an empty new page), so refuse it.
  if (ydoc.store.pendingStructs !== null || ydoc.store.pendingDs !== null) {
    throw new DocumentError("incomplete Yjs history: an update depends on earlier updates that are missing");
  }
  return ydoc;
}

export type YjsMetrics = {
  blocks: number;
  encodedBytes: number;
  loadMs: number;
  encodeMs: number;
  decodeMs: number;
  readBackMs: number;
};

/** Time the Yjs path for a document: load, encode, decode and read back. Used by the Spike A benchmark. */
export function measureYjs(json: unknown, now: () => number = performance.now.bind(performance)): YjsMetrics {
  const doc = parseDoc(json);
  let t = now();
  const ydoc = docToYDoc(doc);
  const loadMs = now() - t;

  t = now();
  const update = encodeDoc(ydoc);
  const encodeMs = now() - t;

  t = now();
  const decoded = decodeDoc(update);
  const decodeMs = now() - t;

  t = now();
  const back = yDocToDoc(decoded);
  const readBackMs = now() - t;

  if (!back.eq(doc)) throw new DocumentError("Yjs round trip changed the document");
  return { blocks: doc.childCount, encodedBytes: update.length, loadMs, encodeMs, decodeMs, readBackMs };
}

/**
 * Makes a live body read as `json`, changing only the blocks that differ, in one transaction with `origin` (M4 PR 4:
 * a re-imported page's new content sent through the sync service, so anyone with the page open sees it). Throws
 * DocumentError for JSON that isn't a valid document, leaving the body as it was.
 */
export function replaceBody(ydoc: Y.Doc, json: unknown, origin: unknown = null): void {
  const doc = parseDoc(json);
  ydoc.transact(() => updateYFragment(ydoc, ydoc.getXmlFragment(BODY), doc, { mapping: new Map(), isOMark: new Map() }), origin);
}
