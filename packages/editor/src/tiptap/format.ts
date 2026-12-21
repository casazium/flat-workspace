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

type Run = { node: PMNode; parent: PMNode; from: number; to: number };

/** Each run of text the selection covers, cut to the selection, with the block it's in. */
function selectedText(state: EditorState): Run[] {
  const { from, to } = state.selection;
  const runs: Run[] = [];
  state.doc.nodesBetween(from, to, (node, pos, parent) => {
    if (node.isText && parent !== null) runs.push({ node, parent, from: Math.max(from, pos), to: Math.min(to, pos + node.nodeSize) });
    return true;
  });
  return runs.filter((r) => r.to > r.from);
}

/**
 * The selected text a mark can go on: text only, so never a mention, a hard break or another inline node (our schema
 * takes no marks on those, and the stored copy would drop them), and not in a block that takes no marks, as code.
 */
function markable(state: EditorState, type: MarkType): Run[] {
  return selectedText(state).filter((r) => r.parent.type.allowsMarkType(type));
}

/** Whether the mark can go on any of the selection; the toolbar's buttons are off where it can't. */
export function canFormat(state: EditorState, name: FormatMark | "link"): boolean {
  const type = state.schema.marks[name];
  return type !== undefined && markable(state, type).length > 0;
}

/** Whether all the selected text that can take the mark has it; false where none can. */
export function hasMark(state: EditorState, name: string): boolean {
  const type = state.schema.marks[name];
  if (type === undefined) return false;
  const runs = markable(state, type);
  return runs.length > 0 && runs.every((r) => type.isInSet(r.node.marks) !== undefined);
}

/** Puts the mark on the selected text, or takes it off where all of it has it; null where it can't go. */
export function toggleFormat(state: EditorState, name: FormatMark): Transaction | null {
  const type = state.schema.marks[name];
  if (type === undefined) return null;
  const runs = markable(state, type);
  if (runs.length === 0) return null;
  const on = hasMark(state, name);
  const tr = state.tr;
  for (const r of runs) {
    if (on) tr.removeMark(r.from, r.to, type);
    else tr.addMark(r.from, r.to, type.create());
  }
  return tr;
}

/** The address of the first link in the selection, or null. */
export function linkOf(state: EditorState): string | null {
  const type = state.schema.marks["link"]!;
  for (const run of selectedText(state)) {
    const mark = type.isInSet(run.node.marks);
    if (mark !== undefined) return String(mark.attrs["href"]);
  }
  return null;
}

/** Links the selected text to what was typed (`linkHref`); null where it isn't an address that may be stored, or there's no text a link can go on. */
export function setLink(state: EditorState, typed: string): Transaction | null {
  const type = state.schema.marks["link"]!;
  const href = linkHref(typed);
  const runs = markable(state, type);
  if (href === null || runs.length === 0) return null;
  const tr = state.tr;
  // A mark replaces any link already there: links exclude each other.
  for (const r of runs) tr.addMark(r.from, r.to, type.create({ href }));
  return tr;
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

/** Opens a link in a new tab, never in the app's own; an email address goes to the mail app, with no tab left behind. */
export function openLink(href: string): void {
  if (/^mailto:/i.test(href)) window.open(href, "_self");
  else window.open(href, "_blank", "noopener,noreferrer");
}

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
