import { BODY, jsonToYDoc } from "@workspace/editor";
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

/**
 * The reference verdict: would the live document, with this update applied, pass fullCheck? A table that was there before
 * may be uneven, or have lost all its cells: the gate mends it (decision 0205), here in the plainest way there is.
 */
export function oracle(live: Y.Doc, update: Uint8Array): boolean {
  const copy = copyDoc(live);
  try {
    const before = new Set(elements(copy.getXmlFragment(BODY), "table").map((t) => `${t._item!.id.client}:${t._item!.id.clock}`));
    Y.applyUpdate(copy, update);
    copy.transact(() => {
      for (const table of elements(copy.getXmlFragment(BODY), "table")) if (before.has(`${table._item!.id.client}:${table._item!.id.clock}`)) evenOut(table);
    });
    fullCheck(copy);
    return true;
  } catch {
    return false;
  } finally {
    copy.destroy();
  }
}

function evenOut(table: Y.XmlElement): void {
  const named = (node: unknown, name: string): node is Y.XmlElement => node instanceof Y.XmlElement && node.nodeName === name;
  if (!table.toArray().every((row) => named(row, "tableRow") && row.toArray().every((cell) => named(cell, "tableCell")))) return;
  if (table.length === 0) table.insert(0, [new Y.XmlElement("tableRow")]);
  const rows = table.toArray() as Y.XmlElement[];
  const width = Math.max(1, ...rows.map((row) => row.length));
  for (const row of rows) while (row.length < width) row.push([tableCell("")]);
}

/** A table cell with one paragraph, without an id, as an editor makes it before giving it one. */
export function tableCell(text: string, header = false): Y.XmlElement {
  const cell = new Y.XmlElement("tableCell");
  cell.setAttribute("header", header as unknown as string);
  cell.insert(0, [paragraph(null, text)]);
  return cell;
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
