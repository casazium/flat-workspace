import { DocumentError, parseDoc } from "@workspace/editor";
import * as Y from "yjs";
import { copyDoc, fullCheck } from "./gate.ts";
import { checkRoots, checkStructure, markName } from "./structure.ts";
import { edit } from "./capture.ts";

/**
 * Repair a stored page that fails validation (design 1.4), instead of refusing it forever: remove top-level
 * blocks that fail validation, give duplicate block ids fresh ids, and drop attributes on the body. Pages
 * whose problem can't be fixed this way (a foreign root type) are refused with CorruptPage.
 */

export class CorruptPage extends Error {
  override name = "CorruptPage";
}

export type RepairNote = { removedBlocks: { index: number; reason: string }[]; renamedIds: Record<string, string[]>; bodyAttributes: string[] };

/** JSON for one element, exactly as y-prosemirror's yXmlFragmentToProsemirrorJSON serializes it. */
export function elementJSON(item: Y.XmlElement | Y.XmlText): object | object[] {
  if (item instanceof Y.XmlText) {
    return (item.toDelta() as { insert: string; attributes?: Record<string, object> }[]).map((d) => ({
      type: "text",
      text: d.insert,
      ...(d.attributes ? { marks: Object.entries(d.attributes).map(([key, attrs]) => ({ type: markName(key), attrs })) } : {}),
    }));
  }
  const attrs = item.getAttributes();
  const children = item.toArray() as (Y.XmlElement | Y.XmlText)[];
  return {
    type: item.nodeName,
    ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
    ...(children.length > 0 ? { content: children.flatMap((c) => elementJSON(c)) } : {}),
  };
}

function blockProblem(block: unknown): string | null {
  if (!(block instanceof Y.XmlElement)) return "not a block element";
  try {
    const stack: Y.AbstractType<any>[] = [block];
    while (stack.length > 0) {
      const t = stack.pop()!;
      checkStructure(t);
      if (t instanceof Y.XmlElement) for (const c of t.toArray()) stack.push(c as Y.AbstractType<any>);
    }
    parseDoc({ type: "doc", content: [elementJSON(block)] });
    return null;
  } catch (error) {
    return (error as Error).message;
  }
}

/** Is the page valid as stored? */
export function isValid(doc: Y.Doc): boolean {
  try {
    fullCheck(doc);
    return true;
  } catch {
    return false;
  }
}

/** Compute the repair as one Yjs update (built on a copy), and what it did. Throws CorruptPage if it can't. */
export function repair(doc: Y.Doc): { update: Uint8Array; note: RepairNote } {
  try {
    checkRoots(doc);
  } catch (error) {
    throw new CorruptPage(`can't repair: ${(error as Error).message}`);
  }
  const work = copyDoc(doc);
  const note: RepairNote = { removedBlocks: [], renamedIds: {}, bodyAttributes: [] };
  let update: Uint8Array;
  try {
    update = edit(work, (body) => {
    for (const key of Object.keys((Y.XmlElement.prototype.getAttributes as () => object).call(body))) {
      note.bodyAttributes.push(key);
      Y.XmlElement.prototype.removeAttribute.call(body, key);
    }
    for (let i = body.length - 1; i >= 0; i--) {
      const problem = blockProblem(body.get(i));
      if (problem !== null) {
        note.removedBlocks.unshift({ index: i, reason: problem });
        body.delete(i, 1);
      }
    }
    const seen = new Set<string>();
    const all: Y.XmlElement[] = [];
    for (const node of body.createTreeWalker((n) => n instanceof Y.XmlElement)) all.push(node as Y.XmlElement);
    const taken = new Set(all.map((e) => e.getAttribute("id")).filter((id): id is string => typeof id === "string"));
    for (const element of all) {
      const id = element.getAttribute("id");
      if (typeof id !== "string") continue;
      if (!seen.has(id)) {
        seen.add(id);
        continue;
      }
      let k = 2;
      while (taken.has(`${id}~${k}`)) k++;
      const fresh = `${id}~${k}`;
      taken.add(fresh);
      seen.add(fresh);
      element.setAttribute("id", fresh);
      (note.renamedIds[id] ??= []).push(fresh);
    }
    });
  } catch (error) {
    // Yjs deletes nested content recursively, so a page far deeper than the gate allows can overflow the stack.
    work.destroy();
    throw new CorruptPage(`can't repair: ${(error as Error).message}`);
  }
  try {
    fullCheck(work);
  } catch (error) {
    throw new CorruptPage(`repair didn't produce a valid page: ${(error as DocumentError).message}`);
  } finally {
    work.destroy();
  }
  return { update, note };
}
