import { Extension, type Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from "@tiptap/y-tiptap";
import * as Y from "yjs";

/**
 * Comment anchors in the editor (M5 plan, "Anchors"). A thread is anchored to a block id and, for a range of text, two
 * Yjs relative positions, so it follows edits made anywhere without being part of the document: comments never enter
 * the Yjs body or its history. This plugin draws open threads as highlights (or a mark beside a whole block), says
 * where each one is now, and makes the anchor for a new one from the selection.
 */
export type ThreadAnchor = { id: string; blockId: string; start: string | null; end: string | null; quote?: string };
/** Where a thread is in the page now: its range, or null when its text or block is gone. */
export type Placement = { from: number; to: number; block: boolean } | null;
export type NewAnchor = { blockId: string; start: string | null; end: string | null; quote: string };

type CommentsState = { threads: readonly ThreadAnchor[]; active: string | null; placed: ReadonlyMap<string, Placement>; decorations: DecorationSet };
type CommentsMeta = { threads: readonly ThreadAnchor[] } | { active: string | null };

export const commentsKey = new PluginKey<CommentsState>("comments");
/** The longest quote kept with a thread: what the commented text said, for when it's gone. */
export const MAX_QUOTE = 500;

const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
};
const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

type Binding = { doc: Y.Doc; type: Y.XmlFragment; mapping: Map<Y.AbstractType<unknown>, PMNode | PMNode[]> };
const bindingOf = (state: EditorState): Binding | null => (ySyncPluginKey.getState(state) as { binding?: Binding | null } | undefined)?.binding ?? null;

/** The position and size of the block with this id, if the page has it. */
export function findBlock(doc: PMNode, blockId: string): { pos: number; node: PMNode } | null {
  let found: { pos: number; node: PMNode } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (node.attrs["id"] === blockId) {
      found = { pos, node };
      return false;
    }
    return true;
  });
  return found;
}

function resolve(state: EditorState, binding: Binding | null, anchor: string | null): number | null {
  if (anchor === null || binding === null) return null;
  try {
    return relativePositionToAbsolutePosition(binding.doc, binding.type, Y.decodeRelativePosition(fromBase64(anchor)), binding.mapping as never);
  } catch {
    return null;
  }
}

/**
 * Where a block says `quote`, if it does just once. A version put back (M5 PR 4) or an undo writes the text again, so
 * the old positions lead nowhere, though the commented words are there to see.
 */
function findQuote(doc: PMNode, blockId: string, quote = ""): Placement {
  const block = quote.trim() === "" ? null : findBlock(doc, blockId);
  if (block === null || !block.node.isTextblock) return null;
  // One character for each position: what isn't text in a line of text is one position long.
  const text = block.node.textBetween(0, block.node.content.size, undefined, " ");
  const at = text.indexOf(quote);
  if (at === -1 || text.indexOf(quote, at + 1) !== -1) return null;
  const from = block.pos + 1 + at;
  return { from, to: from + quote.length, block: false };
}

/** Where every thread is in `state`: a range of text, a whole block, or gone. */
export function placeThreads(state: EditorState, threads: readonly ThreadAnchor[]): Map<string, Placement> {
  const binding = bindingOf(state);
  const placed = new Map<string, Placement>();
  for (const thread of threads) {
    if (thread.start === null || thread.end === null) {
      const block = findBlock(state.doc, thread.blockId);
      placed.set(thread.id, block === null ? null : { from: block.pos, to: block.pos + block.node.nodeSize, block: true });
      continue;
    }
    // A range is found by its text alone, so it follows the text into a block whose id a repair renamed.
    const from = resolve(state, binding, thread.start);
    const to = resolve(state, binding, thread.end);
    // A range whose text was deleted collapses. Unless the same words are back, the thread stays, listed as on text
    // that was removed.
    placed.set(thread.id, from === null || to === null || to <= from ? findQuote(state.doc, thread.blockId, thread.quote) : { from, to, block: false });
  }
  return placed;
}

function decorate(doc: PMNode, placed: ReadonlyMap<string, Placement>, active: string | null): DecorationSet {
  const decorations: Decoration[] = [];
  for (const [id, at] of placed) {
    if (at === null) continue;
    const attrs = { class: id === active ? "comment-anchor comment-active" : "comment-anchor", "data-thread": id };
    decorations.push(at.block ? Decoration.node(at.from, at.to, { ...attrs, class: `${attrs.class} comment-block` }, { thread: id }) : Decoration.inline(at.from, at.to, attrs, { thread: id }));
  }
  return DecorationSet.create(doc, decorations);
}

function build(state: EditorState, threads: readonly ThreadAnchor[], active: string | null): CommentsState {
  const placed = placeThreads(state, threads);
  return { threads, active, placed, decorations: decorate(state.doc, placed, active) };
}

const EMPTY: CommentsState = { threads: [], active: null, placed: new Map(), decorations: DecorationSet.empty };

export const commentsState = (state: EditorState): CommentsState => commentsKey.getState(state) ?? EMPTY;

/** The threads to draw: the page's open threads. Their order doesn't matter. */
export function setThreads(editor: Editor, threads: readonly ThreadAnchor[]): void {
  editor.view.dispatch(editor.state.tr.setMeta(commentsKey, { threads } satisfies CommentsMeta));
}

/** The thread shown as selected, or none. */
export function setActiveThread(editor: Editor, active: string | null): void {
  editor.view.dispatch(editor.state.tr.setMeta(commentsKey, { active } satisfies CommentsMeta));
}

/**
 * The anchor for a new thread on the selection: the innermost block with an id that holds its start, and the range as
 * relative positions; on an empty selection, that whole block. Null where there's no block with an id, or the page
 * isn't bound to its Yjs body yet.
 */
export function anchorFromSelection(state: EditorState): NewAnchor | null {
  const { from, to, empty, $from } = state.selection;
  let blockId: string | null = null;
  for (let depth = $from.depth; depth > 0 && blockId === null; depth--) {
    const id = $from.node(depth).attrs["id"];
    if (typeof id === "string" && id !== "") blockId = id;
  }
  if (blockId === null) return null;
  if (empty) return { blockId, start: null, end: null, quote: $from.parent.textContent.slice(0, MAX_QUOTE) };
  const binding = bindingOf(state);
  if (binding === null) return null;
  const encode = (pos: number) => toBase64(Y.encodeRelativePosition(absolutePositionToRelativePosition(pos, binding.type, binding.mapping as never)));
  return { blockId, start: encode(from), end: encode(to), quote: state.doc.textBetween(from, to, " ", " ").slice(0, MAX_QUOTE) };
}

/** The thread drawn at a position, if any: the innermost range there. */
export function threadAt(state: EditorState, pos: number): string | null {
  const found = commentsState(state).decorations.find(pos, pos, (spec) => typeof spec["thread"] === "string");
  if (found.length === 0) return null;
  found.sort((a, b) => a.to - a.from - (b.to - b.from));
  return found[0]!.spec["thread"] as string;
}

export type CommentsOptions = { onSelect?: (threadId: string) => void };

/**
 * Remote changes and new threads place every thread again from its anchor; local typing maps the highlights through
 * the edit, which is what the anchors would give, without walking a long page on every key.
 */
export const Comments = Extension.create<CommentsOptions>({
  name: "comments",
  addOptions: () => ({}),
  addProseMirrorPlugins() {
    const options = this.options;
    return [
      new Plugin<CommentsState>({
        key: commentsKey,
        state: {
          init: () => EMPTY,
          apply(tr: Transaction, value: CommentsState, _old: EditorState, next: EditorState): CommentsState {
            const meta = tr.getMeta(commentsKey) as CommentsMeta | undefined;
            if (meta !== undefined && "threads" in meta) return build(next, meta.threads, value.active);
            if (meta !== undefined && "active" in meta) return { ...value, active: meta.active, decorations: decorate(next.doc, value.placed, meta.active) };
            if (!tr.docChanged || value.threads.length === 0) return value;
            if (tr.getMeta(ySyncPluginKey) !== undefined) return build(next, value.threads, value.active);
            const placed = new Map<string, Placement>();
            for (const [id, at] of value.placed) {
              if (at === null) {
                placed.set(id, null);
                continue;
              }
              const from = tr.mapping.map(at.from, 1);
              const to = tr.mapping.map(at.to, -1);
              placed.set(id, to <= from ? null : { from, to, block: at.block });
            }
            return { ...value, placed, decorations: value.decorations.map(tr.mapping, tr.doc) };
          },
        },
        props: {
          decorations: (state) => commentsState(state).decorations,
          handleClick: (view, pos) => {
            const thread = threadAt(view.state, pos);
            if (thread === null || options.onSelect === undefined) return false;
            options.onSelect(thread);
            return false;
          },
        },
      }),
    ];
  },
});
