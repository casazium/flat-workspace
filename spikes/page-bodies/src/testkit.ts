import { jsonToYDoc } from "@workspace/editor";
import { generateDocument } from "@workspace/editor/fixtures";
import * as Y from "yjs";
import { copyDoc, fullCheck } from "./gate.ts";

/** Shared helpers for tests and the benchmark: build pages and capture the update an edit produces. */

export const page = (blocks = 20, seed = 1): Y.Doc => jsonToYDoc(generateDocument({ blocks, seed }));

export { edit } from "./capture.ts";

/** A paragraph element with an id and text. */
export function paragraph(id: string | null, text = "hello"): Y.XmlElement {
  const p = new Y.XmlElement("paragraph");
  if (id !== null) p.setAttribute("id", id);
  if (text.length > 0) p.insert(0, [new Y.XmlText(text)]);
  return p;
}

/** The reference verdict: would the live document, with this update applied, pass fullCheck? */
export function oracle(live: Y.Doc, update: Uint8Array): boolean {
  const copy = copyDoc(live);
  try {
    Y.applyUpdate(copy, update);
    fullCheck(copy);
    return true;
  } catch {
    return false;
  } finally {
    copy.destroy();
  }
}

/** Elements of a type, in document order. */
export function elements(body: Y.XmlFragment, nodeName: string): Y.XmlElement[] {
  const found: Y.XmlElement[] = [];
  for (const node of body.createTreeWalker((n) => n instanceof Y.XmlElement && n.nodeName === nodeName)) found.push(node as Y.XmlElement);
  return found;
}

/** The first XmlText inside an element, depth-first. */
export function firstText(element: Y.XmlElement | Y.XmlFragment): Y.XmlText {
  for (const node of element.createTreeWalker((n) => n instanceof Y.XmlText)) return node as Y.XmlText;
  throw new Error("no text");
}
