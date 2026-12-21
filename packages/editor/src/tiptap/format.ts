import { Extension } from "@tiptap/core";
import type { Mark, MarkType, Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { linkHref } from "../url.ts";

/**
 * Formatting from the selection toolbar (decision 0125): marks on the selected words, links on them, opening a link,
 * and the hint on an empty page. The toolbar itself is the app's; these are what its buttons do.
 */

/** The marks the toolbar offers, in its order, with the keys that do the same. */
export const FORMATS = [
  { mark: "bold", label: "Bold", keys: "Mod-B" },
  { mark: "italic", label: "Italic", keys: "Mod-I" },
  { mark: "underline", label: "Underline", keys: "Mod-U" },
  { mark: "strike", label: "Strikethrough", keys: "Mod-Shift-X" },
  { mark: "inlineCode", label: "Code", keys: "Mod-E" },
] as const;
export type FormatMark = (typeof FORMATS)[number]["mark"];

/** Each run of text the selection covers, cut to the selection. */
function selectedText(state: EditorState): Array<{ node: PMNode; from: number; to: number }> {
  const { from, to } = state.selection;
  const runs: Array<{ node: PMNode; from: number; to: number }> = [];
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (node.isText) runs.push({ node, from: Math.max(from, pos), to: Math.min(to, pos + node.nodeSize) });
    return true;
  });
  return runs.filter((r) => r.to > r.from);
}

/** Whether every selected character has the mark; false where nothing with text is selected. */
export function hasMark(state: EditorState, name: string): boolean {
  const type = state.schema.marks[name];
  const runs = selectedText(state);
  return type !== undefined && runs.length > 0 && runs.every((r) => type.isInSet(r.node.marks) !== undefined);
}

/** Whether the mark can go on the selection: not inside code blocks, or with marks the selection's text excludes. */
function allowed(state: EditorState, type: MarkType): boolean {
  if (state.selection.empty) return false;
  let ok = false;
  const { from, to } = state.selection;
  state.doc.nodesBetween(from, to, (node, pos, parent) => {
    if (node.isText && parent !== null && parent.type.allowsMarkType(type) && pos + node.nodeSize > from && pos < to) ok = true;
    return !ok;
  });
  return ok;
}

/** Puts the mark on the selected text, or takes it off where all of it has it; null where it can't go. */
export function toggleFormat(state: EditorState, name: FormatMark): Transaction | null {
  const type = state.schema.marks[name];
  if (type === undefined || !allowed(state, type)) return null;
  const { from, to } = state.selection;
  return hasMark(state, name) ? state.tr.removeMark(from, to, type) : state.tr.addMark(from, to, type.create());
}

/** The address of the link the selection starts in, or null. */
export function linkOf(state: EditorState): string | null {
  const type = state.schema.marks["link"]!;
  for (const run of selectedText(state)) {
    const mark = type.isInSet(run.node.marks);
    if (mark !== undefined) return String(mark.attrs["href"]);
  }
  return null;
}

/** Links the selected text to what was typed (`linkHref`); null where it isn't an address that may be stored. */
export function setLink(state: EditorState, typed: string): Transaction | null {
  const type = state.schema.marks["link"]!;
  const href = linkHref(typed);
  if (href === null || !allowed(state, type)) return null;
  const { from, to } = state.selection;
  return state.tr.removeMark(from, to, type).addMark(from, to, type.create({ href }));
}

/** The whole of each link the selection touches, so a link half selected goes in one piece. */
function linkSpan(doc: PMNode, pos: number, mark: Mark, side: -1 | 1): number {
  let at = pos;
  for (;;) {
    const $at = doc.resolve(at);
    const next = side === 1 ? $at.nodeAfter : $at.nodeBefore;
    if (next === null || !next.isText || !mark.isInSet(next.marks)) return at;
    at += side * next.nodeSize;
  }
}

/** Takes the links off the selected text, each link the selection touches in full. */
export function removeLink(state: EditorState): Transaction {
  const type = state.schema.marks["link"]!;
  const tr = state.tr;
  for (const run of selectedText(state)) {
    const mark = type.isInSet(run.node.marks);
    if (mark === undefined) continue;
    tr.removeMark(linkSpan(state.doc, run.from, mark, -1), linkSpan(state.doc, run.to, mark, 1), type);
  }
  return tr;
}

/** Opens a link in a new tab, never in the app's own. */
export const openLink = (href: string): void => void window.open(href, "_blank", "noopener,noreferrer");

export const emptyHintKey = new PluginKey("emptyHint");

/** Whether the page holds nothing: one empty paragraph. */
export const isEmptyPage = (doc: PMNode): boolean => doc.childCount === 1 && doc.firstChild!.type.name === "paragraph" && doc.firstChild!.content.size === 0;

/**
 * Links and empty pages. A link opens in a new tab on Ctrl-click or Cmd-click, or on a click where the page can't be
 * edited; a plain click on an editable page puts the cursor in it. An empty page someone can edit says how to start.
 */
export const Writing = Extension.create<{ hint: string; open: (href: string) => void }>({
  name: "writing",
  addOptions: () => ({ hint: "Write here, or type / for headings, lists, tables and more.", open: openLink }),
  addProseMirrorPlugins() {
    const { hint, open } = this.options;
    return [
      new Plugin({
        key: emptyHintKey,
        props: {
          decorations: (state) =>
            // Read at each drawing: a page can stop being editable, and the hint then goes.
            this.editor.isEditable && isEmptyPage(state.doc) ? DecorationSet.create(state.doc, [Decoration.node(0, state.doc.firstChild!.nodeSize, { class: "empty-hint", "data-hint": hint })]) : null,
          handleDOMEvents: {
            click: (view, event) => {
              const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
              if (link === null || !view.dom.contains(link)) return false;
              // Never followed in the app's own tab, which would leave the page.
              event.preventDefault();
              const href = link.getAttribute("href")!;
              if (!view.editable || event.metaKey || event.ctrlKey) open(href);
              return true;
            },
          },
        },
      }),
    ];
  },
});
