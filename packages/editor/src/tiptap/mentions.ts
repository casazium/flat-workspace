import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { localDate, RefStore } from "./refs.ts";

/**
 * Mentions (M1 plan, step 7b): typing "@" after a space or at the start of a line lists people, pages and dates that
 * match what follows. Choosing one inserts a mention node: our schema's kind and target id, nothing else.
 */
export type MentionKind = "user" | "page" | "date";
export type MentionItem = { kind: MentionKind; targetId: string; label: string };
export type MentionState =
  | { active: false; dismissedAt: number | null }
  | { active: true; from: number; to: number; query: string; items: MentionItem[]; index: number; dismissedAt: null };
type MentionMeta = { move: 1 | -1 } | { index: number } | { close: true };

export const mentionKey = new PluginKey<MentionState>("mentions");
export const MAX_MENTION_ITEMS = 8;
const INACTIVE: MentionState = { active: false, dismissedAt: null };
const QUERY = /(?:^|\s)@([^\s@]{0,30})$/;

/** People, then pages, then dates, whose name or title contains the query (dates by prefix), at most eight. */
export function suggestMentions(query: string, refs: RefStore, now = new Date()): MentionItem[] {
  const q = query.toLowerCase();
  const people = refs.allMembers().filter((m) => m.name.toLowerCase().includes(q)).map((m): MentionItem => ({ kind: "user", targetId: m.id, label: m.name }));
  const pages = refs.allPages().filter((p) => (p.title || "Untitled").toLowerCase().includes(q)).map((p): MentionItem => ({ kind: "page", targetId: p.id, label: p.title.trim() === "" ? "Untitled" : p.title }));
  const named = [
    { label: "Today", offset: 0 },
    { label: "Tomorrow", offset: 1 },
    { label: "Yesterday", offset: -1 },
  ].filter((d) => d.label.toLowerCase().startsWith(q));
  const dates: MentionItem[] = named.map((d) => ({ kind: "date", targetId: localDate(now, d.offset), label: d.label }));
  const typed = /^(\d{4})-(\d{2})-(\d{2})$/.exec(query);
  if (typed !== null) {
    const d = new Date(Date.UTC(Number(typed[1]), Number(typed[2]) - 1, Number(typed[3])));
    if (d.toISOString().slice(0, 10) === query) dates.unshift({ kind: "date", targetId: query, label: query });
  }
  return [...people, ...pages, ...dates].slice(0, MAX_MENTION_ITEMS);
}

function trigger(state: EditorState): { from: number; to: number; query: string } | null {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code === true) return null;
  const before = $from.parent.textBetween(Math.max(0, $from.parentOffset - 40), $from.parentOffset, undefined, "￼");
  const match = QUERY.exec(before);
  if (match === null) return null;
  return { from: $from.pos - match[1]!.length - 1, to: $from.pos, query: match[1]! };
}

export const mentionState = (state: EditorState): MentionState => mentionKey.getState(state) ?? INACTIVE;

export function setMention(editor: Editor, meta: MentionMeta): void {
  editor.view.dispatch(editor.state.tr.setMeta(mentionKey, meta));
}

/** Replaces "@query" with the mention and a space after it. */
export function insertMention(editor: Editor, item: MentionItem): boolean {
  const menu = mentionState(editor.state);
  if (!menu.active) return false;
  const mention = editor.schema.nodes["mention"]!.create({ kind: item.kind, targetId: item.targetId });
  editor.view.dispatch(editor.state.tr.replaceWith(menu.from, menu.to, [mention, editor.schema.text(" ")]).scrollIntoView());
  (editor.extensionManager.extensions.find((e) => e.name === "mentions")?.options as MentionOptions | undefined)?.onInsert(item);
  return true;
}

/** `onInsert`: called with each mention picked from the list, once it is in the page (M5 PR 2). */
export type MentionOptions = { refs: RefStore; now: () => Date; onInsert: (item: MentionItem) => void };

export const Mentions = Extension.create<MentionOptions>({
  name: "mentions",
  addOptions() {
    return { refs: new RefStore(), now: () => new Date(), onInsert: () => {} };
  },
  addProseMirrorPlugins() {
    const editor = this.editor;
    const { refs, now } = this.options;
    return [
      new Plugin<MentionState>({
        key: mentionKey,
        state: {
          init: () => INACTIVE,
          apply(tr, prev, _old, state) {
            const found = trigger(state);
            if (found === null) return INACTIVE;
            const meta = tr.getMeta(mentionKey) as MentionMeta | undefined;
            if (meta !== undefined && "close" in meta) return { active: false, dismissedAt: found.from };
            if (!prev.active && prev.dismissedAt === found.from) return prev;
            const items = suggestMentions(found.query, refs, now());
            let index = prev.active && prev.from === found.from && prev.query === found.query ? prev.index : 0;
            if (meta !== undefined && "move" in meta && items.length > 0) index = (index + meta.move + items.length) % items.length;
            if (meta !== undefined && "index" in meta) index = meta.index;
            return { active: true, ...found, items, index: Math.min(index, Math.max(0, items.length - 1)), dismissedAt: null };
          },
        },
        props: {
          handleKeyDown(view, event) {
            const menu = mentionState(view.state);
            if (!menu.active) return false;
            if (event.key === "Escape") {
              setMention(editor, { close: true });
              return true;
            }
            if (menu.items.length === 0) return false;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              setMention(editor, { move: event.key === "ArrowDown" ? 1 : -1 });
              return true;
            }
            if (event.key === "Enter" || event.key === "Tab") return insertMention(editor, menu.items[menu.index]!);
            return false;
          },
        },
      }),
    ];
  },
});
