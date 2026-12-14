import { Fragment, Slice, type Node as PMNode, type ResolvedPos } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
import * as Y from "yjs";

/**
 * Inline assist in the editor (M6 plan, "Inline assist"): what a selection sends, how it is held while an answer
 * streams, and how an accepted answer goes into the page. The answer is put in by one ordinary transaction, the
 * person's own edit, so undo, sync, offline and history treat it as typing. Nothing here talks to a server.
 */

/** Characters of the page sent from either side of the selection (packages/ai's CONTEXT_CHARS). */
export const ASSIST_CONTEXT = 1_000;
/** Blocks a selection can only take whole, and that an answer never replaces: it goes in below them. */
const STRUCTURES = new Set(["table", "toggle"]);
const UNREPLACEABLE = new Set(["table", "toggle", "image", "file", "divider", "pageLink", "linkCard", "code"]);
const PARAGRAPHS = "\n\n";

/** What an action does with its answer: take the selection's place, or go in below it. */
export type AssistPlacement = "replace" | "below";
export const PLACEMENT: Readonly<Record<string, AssistPlacement>> = { improve: "replace", shorten: "replace", fix: "replace", translate: "replace", custom: "replace", summarize: "below", continue: "below" };

export type AssistRange = {
  /** Where the text to work on starts and ends; a selection half across a table or toggle takes all of it. */
  readonly from: number;
  readonly to: number;
  readonly text: string;
  readonly before: string;
  readonly after: string;
  /** Whether the selection was widened to whole blocks. */
  readonly widened: boolean;
};

const textOf = (doc: PMNode, from: number, to: number) => doc.textBetween(from, to, PARAGRAPHS, " ");

/** The outermost table or toggle around `$pos` that doesn't also hold `other`, as a range of whole blocks. */
function structureAround($pos: ResolvedPos, other: number): { from: number; to: number } | null {
  for (let depth = 1; depth <= $pos.depth; depth++) {
    if (!STRUCTURES.has($pos.node(depth).type.name)) continue;
    const from = $pos.before(depth);
    const to = $pos.after(depth);
    if (other < from || other > to) return { from, to };
  }
  return null;
}

const CELLS = new Set(["tableCell", "tableHeader"]);
/** The cell around `$pos` and the table holding it, if any. */
function cellAround($pos: ResolvedPos): { cell: number; table: { from: number; to: number } } | null {
  for (let depth = $pos.depth; depth > 1; depth--) {
    if (CELLS.has($pos.node(depth).type.name)) {
      for (let up = depth - 1; up > 0; up--) if ($pos.node(up).type.name === "table") return { cell: $pos.before(depth), table: { from: $pos.before(up), to: $pos.after(up) } };
    }
  }
  return null;
}
/** A table whose cells the range's ends are in, when they're different cells: text can't replace across cells. */
function acrossCells(doc: PMNode, from: number, to: number): { from: number; to: number } | null {
  const start = cellAround(doc.resolve(from));
  const end = cellAround(doc.resolve(to));
  if (start === null || end === null || start.cell === end.cell) return null;
  return start.table.from <= end.table.from ? start.table : end.table;
}

/**
 * A range trimmed to the text it covers: a selection dragged to the start of the next block, or from the end of the
 * one before, ends where its text does, so an answer neither joins those blocks nor goes in one block too low. A range
 * holding no text block keeps its ends.
 */
function trimToText(doc: PMNode, from: number, to: number): { from: number; to: number } {
  let first: number | null = null;
  let last = to;
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return true;
    const start = Math.max(from, pos + 1);
    const end = Math.min(to, pos + 1 + node.content.size);
    if (end > start) {
      first ??= start;
      last = end;
    }
    return false;
  });
  return first === null ? { from, to } : { from: first, to: last };
}

/**
 * The text a selection, or another range, sends, with a little on either side; null for an empty or textless one.
 */
export function assistRange(state: EditorState, range: { from: number; to: number } = state.selection): AssistRange | null {
  if (range.from === range.to) return null;
  const doc = state.doc;
  let { from, to } = trimToText(doc, range.from, range.to);
  let widened = false;
  // Widen until nothing changes: taking one structure whole can reach into another. An end is checked against the
  // other end and against where it was before trimming, so trimming into a table or toggle takes it whole too.
  for (let changed = true; changed; ) {
    changed = false;
    const found = [
      structureAround(doc.resolve(from), to),
      structureAround(doc.resolve(from), range.from),
      structureAround(doc.resolve(to), from),
      structureAround(doc.resolve(to), range.to),
      acrossCells(doc, from, to),
    ];
    for (const s of found) {
      if (s === null) continue;
      if (s.from < from) [from, changed, widened] = [s.from, true, true];
      if (s.to > to) [to, changed, widened] = [s.to, true, true];
    }
  }
  const text = textOf(doc, from, to);
  if (text.trim() === "") return null;
  return { from, to, text, before: textOf(doc, 0, from).slice(-ASSIST_CONTEXT), after: textOf(doc, to, doc.content.size).slice(0, ASSIST_CONTEXT), widened };
}

/**
 * `/ai` on an empty line works on the block of text just above it. Null when the cursor isn't on an empty line or
 * nothing above has text.
 */
export function rangeAbove(state: EditorState): { from: number; to: number } | null {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.content.size !== 0) return null;
  let found: { from: number; to: number } | null = null;
  state.doc.nodesBetween(0, $from.before(), (node, pos) => {
    if (node.isTextblock && pos + node.nodeSize <= $from.before() && node.textContent.trim() !== "") found = { from: pos + 1, to: pos + 1 + node.content.size };
    return !node.isTextblock;
  });
  return found;
}

// --- Holding the range while the answer streams ---

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
};
const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
type Binding = { doc: Y.Doc; type: Y.XmlFragment; mapping: Map<Y.AbstractType<unknown>, PMNode | PMNode[]> };
const bindingOf = (state: EditorState): Binding | null => (ySyncPluginKey.getState(state) as { binding?: Binding | null } | undefined)?.binding ?? null;

/** A range held as Yjs relative positions, which follow everyone's edits, with the text it held. */
export type HeldRange = { readonly from: string; readonly to: string; readonly text: string };

/** Holds a range; null where the page isn't bound to its Yjs body yet. */
export function holdRange(state: EditorState, range: { from: number; to: number; text: string }): HeldRange | null {
  const binding = bindingOf(state);
  if (binding === null) return null;
  const encode = (pos: number) => toBase64(Y.encodeRelativePosition(absolutePositionToRelativePosition(pos, binding.type, binding.mapping as never)));
  return { from: encode(range.from), to: encode(range.to), text: range.text };
}

/** Where a held range is now; null when it can't be found. */
export function findHeld(state: EditorState, held: HeldRange): { from: number; to: number } | null {
  const binding = bindingOf(state);
  if (binding === null) return null;
  try {
    const at = (text: string) => relativePositionToAbsolutePosition(binding.doc, binding.type, Y.decodeRelativePosition(fromBase64(text)), binding.mapping as never);
    const from = at(held.from);
    const to = at(held.to);
    return from === null || to === null || from > to ? null : { from, to };
  } catch {
    return null;
  }
}

// --- Putting the answer in ---

/**
 * Ends the undo step being gathered, so what comes next is a step of its own: called on either side of an accepted
 * answer, so undo takes the answer out without the typing just before it, or puts back nothing typed after.
 */
export function separateUndo(state: EditorState): void {
  yUndoPluginKey.getState(state)?.undoManager.stopCapturing();
}

/** The answer's paragraphs: blank lines part them, other line breaks become spaces. */
export function paragraphsOf(answer: string): string[] {
  return answer
    .replace(/\r\n?/g, "\n")
    .split(/\n[ \t]*\n/)
    .map((p) => p.replace(/\s*\n\s*/g, " ").trim())
    .filter((p) => p !== "");
}

/** What happened to an accepted answer, said in the panel; null when it simply took the selection's place. */
export type AcceptNote = null | "changed" | "below" | "structure" | "joined";
export const NOTES: Readonly<Record<Exclude<AcceptNote, null>, string>> = {
  changed: "The selected text changed while the answer was written, so it went in below instead.",
  below: "Added below the selection.",
  structure: "The selection holds a table or other block that text can't replace, so the answer went in below it.",
  joined: "Joined into one line to fit the heading.",
};

const paragraph = (state: EditorState, text: string) => state.schema.nodes["paragraph"]!.create(null, text === "" ? null : state.schema.text(text));

/** Puts blocks in at the first of these places that can hold them, ending at the end of the page. */
function insertBlocks(tr: Transaction, places: readonly number[], blocks: readonly PMNode[]): Transaction {
  const fragment = Fragment.from(blocks as PMNode[]);
  for (const pos of [...places, tr.doc.content.size]) {
    const $pos = tr.doc.resolve(pos);
    if ($pos.parent.canReplace($pos.index(), $pos.index(), fragment)) return tr.insert(pos, fragment);
  }
  /* c8 ignore next 2 -- the page holds blocks, so its end always can */
  return tr;
}

/** Blocks an answer's paragraphs don't go inside: in a list, they go after the list, not into the item. */
const ITEMS = new Set(["listItem", "todo"]);

/** Below the text block at `pos`, then below each block holding it, outwards; never inside a list's item. */
function placesBelow(doc: PMNode, pos: number): number[] {
  const $pos = doc.resolve(Math.min(Math.max(pos, 0), doc.content.size));
  const places: number[] = [];
  for (let depth = $pos.depth; depth > 0; depth--) {
    let insideItem = false;
    for (let d = depth - 1; d > 0; d--) if (ITEMS.has($pos.node(d).type.name)) insideItem = true;
    if (!insideItem) places.push($pos.after(depth));
  }
  return places.length === 0 ? [pos] : places;
}

/** Whether the range reaches into a block text can't replace; blocks holding the whole range don't count. */
function holdsUnreplaceable(doc: PMNode, from: number, to: number): boolean {
  let found = false;
  doc.nodesBetween(from, to, (node, pos) => {
    const holdsRange = pos < from && pos + node.nodeSize > to;
    if (!holdsRange && UNREPLACEABLE.has(node.type.name)) found = true;
    return !found;
  });
  return found;
}

/**
 * The transaction that puts an accepted answer in, and what to tell the person. `held` is the range as it was asked
 * about and `now` where it is now (null when it can't be found): if its text changed meanwhile, the answer goes in
 * below where it was, never over words someone else just wrote. Null when the answer has no text.
 */
export function acceptAnswer(state: EditorState, held: { text: string }, now: { from: number; to: number } | null, placement: AssistPlacement, answer: string): { tr: Transaction; note: AcceptNote } | null {
  const paragraphs = paragraphsOf(answer);
  if (paragraphs.length === 0) return null;
  const tr = state.tr;
  const doc = state.doc;
  const blocks = () => paragraphs.map((p) => paragraph(state, p));
  if (now === null || textOf(doc, now.from, now.to) !== held.text) {
    return { tr: insertBlocks(tr, now === null ? [] : placesBelow(doc, now.from), blocks()), note: "changed" };
  }
  const { from, to } = now;
  if (placement === "below") return { tr: insertBlocks(tr, placesBelow(doc, to), blocks()), note: "below" };
  if (holdsUnreplaceable(doc, from, to)) return { tr: insertBlocks(tr, placesBelow(doc, to), blocks()), note: "structure" };
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);
  if ($from.parent === $to.parent && $from.parent.type.name === "code") {
    // A code block holds text as it is, line breaks and all.
    return { tr: tr.insertText(answer.replace(/\r\n?/g, "\n").replace(/^\n+|\n+$/g, ""), from, to), note: null };
  }
  if ($from.parent === $to.parent && $from.parent.type.name !== "paragraph" && paragraphs.length > 1) {
    return { tr: tr.insertText(paragraphs.join(" "), from, to), note: "joined" };
  }
  // As a paste would: the first paragraph joins the text before the selection and the last the text after it.
  tr.replaceRange(from, to, new Slice(Fragment.from(blocks()), 1, 1));
  return { tr, note: null };
}
