import { BODY, DocumentError, schema } from "@workspace/editor";
import type { NodeType } from "prosemirror-model";
import * as Y from "yjs";

/**
 * Structural rules for a page body's Yjs types: shapes the editor never produces and that our validation
 * would otherwise not see. ProseMirror silently drops undeclared attributes, and y-prosemirror's serializer
 * skips map entries, format items outside text and subdocuments, so without these checks such content would
 * be stored and broadcast unvalidated (design 1.2 step 4).
 *
 * Every rule here looks at one type and its direct items only, so the gate can apply it to just the types an
 * update touched, and fullCheck can apply it to every type.
 */

/** y-prosemirror stores overlapping marks of one type as "name--hash". */
export const markName = (key: string): string => /^(.*)(--[a-zA-Z0-9+/=]{8})$/.exec(key)?.[1] ?? key;

const isPrimitive = (v: unknown): boolean => v === null || typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

const fail = (message: string): never => {
  throw new DocumentError(message);
};

/** Live (non-deleted) map entries of a type: attributes on elements, nothing anywhere else. */
function liveMapKeys(type: Y.AbstractType<any>): string[] {
  const keys: string[] = [];
  for (const [key, item] of type._map) if (!item.deleted) keys.push(key);
  return keys;
}

/** Live child items of a type, in order. */
function liveItems(type: Y.AbstractType<any>): Y.Item[] {
  const items: Y.Item[] = [];
  for (let n = type._start; n !== null; n = n.right) if (!n.deleted) items.push(n);
  return items;
}

/** The schema node type for an element, or a DocumentError. */
export function nodeTypeOf(element: Y.XmlElement): NodeType {
  const type = Object.hasOwn(schema.nodes, element.nodeName) ? schema.nodes[element.nodeName] : undefined;
  if (type === undefined || type === schema.topNodeType || type.isText) fail(`unknown node type "${element.nodeName}"`);
  return type as NodeType;
}

function checkElement(element: Y.XmlElement): void {
  const type = nodeTypeOf(element);
  const declared = type.spec.attrs ?? {};
  for (const key of liveMapKeys(element)) {
    if (!Object.hasOwn(declared, key)) fail(`${type.name}: attribute "${key}" isn't part of the schema`);
    // An attribute is one value. An item holding more is read as its last, with the rest stored unseen.
    if (element._map.get(key)?.length !== 1) fail(`${type.name}: attribute "${key}" must hold one value`);
    if (!isPrimitive(element.getAttribute(key))) fail(`${type.name}: attribute "${key}" must be a string, number, boolean or null`);
  }
  for (const item of liveItems(element)) {
    if (!(item.content instanceof Y.ContentType)) fail(`${type.name}: children must be elements or text`);
    const child = (item.content as Y.ContentType).type;
    if (child instanceof Y.XmlText) {
      if (!type.inlineContent) fail(`${type.name}: text isn't allowed here`);
    } else if (!(child instanceof Y.XmlElement)) {
      fail(`${type.name}: children must be elements or text`);
    }
  }
}

function checkText(text: Y.XmlText): void {
  if (liveMapKeys(text).length > 0) fail("text can't have attributes");
  if (!(text.parent instanceof Y.XmlElement) || !nodeTypeOf(text.parent).inlineContent) fail("text isn't allowed here");
  for (const item of liveItems(text)) {
    const content = item.content;
    if (content instanceof Y.ContentString) continue;
    if (!(content instanceof Y.ContentFormat)) fail("text may only contain characters and formatting");
    const format = content as Y.ContentFormat;
    const name = markName(format.key);
    const mark = Object.hasOwn(schema.marks, name) ? schema.marks[name] : undefined;
    if (mark === undefined) fail(`unknown mark "${name}"`);
    if (format.value === null) continue;
    if (typeof format.value !== "object" || Array.isArray(format.value)) fail(`mark "${name}": attributes must be an object`);
    const declared = mark!.spec.attrs ?? {};
    for (const [key, value] of Object.entries(format.value as object)) {
      if (!Object.hasOwn(declared, key)) fail(`mark "${name}": attribute "${key}" isn't part of the schema`);
      if (!isPrimitive(value)) fail(`mark "${name}": attribute "${key}" must be a string, number, boolean or null`);
    }
  }
}

function checkBody(body: Y.XmlFragment): void {
  if (liveMapKeys(body).length > 0) fail("the page body can't have attributes");
  for (const item of liveItems(body)) {
    if (!(item.content instanceof Y.ContentType) || !((item.content as Y.ContentType).type instanceof Y.XmlElement)) {
      fail("the page body may only contain blocks");
    }
  }
}

/** Structural rules for one type (not its descendants). */
export function checkStructure(type: Y.AbstractType<any>): void {
  if (type instanceof Y.XmlElement) checkElement(type);
  else if (type instanceof Y.XmlText) checkText(type);
  else if (type instanceof Y.XmlFragment) checkBody(type);
  else fail("unexpected shared type in the page body");
}

/** The document may hold only the page body. */
export function checkRoots(doc: Y.Doc): void {
  for (const name of doc.share.keys()) if (name !== BODY) fail(`unexpected root type "${name}"`);
  // A root type that arrived in an update stays a generic placeholder until it's first read with a concrete
  // type; reading it as a fragment converts it (and throws if it was already defined as something else).
  try {
    doc.getXmlFragment(BODY);
  } catch {
    fail("the page body must be an XML fragment");
  }
}

/** Every type under the body, depth-first, including the body itself. */
export function* allTypes(doc: Y.Doc): Generator<Y.AbstractType<any>> {
  const stack: Y.AbstractType<any>[] = [doc.getXmlFragment(BODY)];
  while (stack.length > 0) {
    const type = stack.pop()!;
    yield type;
    if (type instanceof Y.XmlText) continue;
    for (const item of liveItems(type)) if (item.content instanceof Y.ContentType) stack.push((item.content as Y.ContentType).type);
  }
}

/** Structural rules over the whole document. */
export function checkAllStructure(doc: Y.Doc): void {
  checkRoots(doc);
  for (const type of allTypes(doc)) checkStructure(type);
}
