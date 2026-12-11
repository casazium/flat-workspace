import { jsonToYDoc } from "@workspace/editor";
import * as Y from "yjs";
import { fullCheck } from "./gate.ts";

/**
 * A new page's body as the sync service stores it, from a document's JSON, checked as the update gate checks a whole
 * document first: content written straight to Postgres (seeding, imports) meets the rules anyone's edits must. Throws
 * the gate's error for a document that breaks one. Exported for the API's import jobs (M4 PR 2), which write a page's
 * row and body in one transaction.
 */
export function storedBody(doc: unknown): Uint8Array {
  const ydoc = jsonToYDoc(doc);
  try {
    fullCheck(ydoc);
    return Y.encodeStateAsUpdate(ydoc);
  } finally {
    ydoc.destroy();
  }
}
