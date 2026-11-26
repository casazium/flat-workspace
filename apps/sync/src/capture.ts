import { BODY } from "@workspace/editor";
import * as Y from "yjs";

/** Run an edit on a document and return the single update it produced (merged if Yjs emitted several). */
export function edit(doc: Y.Doc, fn: (body: Y.XmlFragment, doc: Y.Doc) => void): Uint8Array {
  const updates: Uint8Array[] = [];
  const listen = (u: Uint8Array) => updates.push(u);
  doc.on("update", listen);
  try {
    doc.transact(() => fn(doc.getXmlFragment(BODY), doc));
  } finally {
    doc.off("update", listen);
  }
  return updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates);
}
