import { Extension, type Editor } from "@tiptap/core";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { isWebUrl } from "../validate.ts";
import { askForTitle } from "./link-previews.ts";
import { tableActions, tableChange, type TableActionId } from "./table-actions.ts";
import { cellAt } from "./tables.ts";

/**
 * The slash menu (M1 plan, step 7): typing "/" in an empty paragraph lists the blocks it can become, filtered by what
 * follows. This plugin keeps the menu's state and runs the choice; the app draws the menu from `slashKey`'s state.
 * Every item makes only nodes and attributes from our schema, and a test checks each against parseDoc.
 */
/** `asks` names what the menu must ask before making the block: a web link, a page of this workspace, or files to upload. */
export type SlashItem = { id: SlashItemId; label: string; hint: string; keywords: string[]; asks?: "url" | "page" | "file" | "ai" };
export type SlashItemId = TableActionId | "ai" | "upload" | "text" | "h1" | "h2" | "h3" | "bullets" | "numbers" | "todo" | "toggle" | "quote" | "callout" | "code" | "divider" | "table" | "image" | "linkCard" | "pageLink";

export const SLASH_ITEMS: readonly SlashItem[] = [
  { id: "text", label: "Text", hint: "A plain paragraph", keywords: ["paragraph", "plain"] },
  { id: "h1", label: "Heading 1", hint: "Big section heading", keywords: ["title", "h1", "#"] },
  { id: "h2", label: "Heading 2", hint: "Medium section heading", keywords: ["subtitle", "h2", "##"] },
  { id: "h3", label: "Heading 3", hint: "Small section heading", keywords: ["h3", "###"] },
  { id: "bullets", label: "Bulleted list", hint: "A simple list", keywords: ["unordered", "ul", "-"] },
  { id: "numbers", label: "Numbered list", hint: "A list in order", keywords: ["ordered", "ol", "1."] },
  { id: "todo", label: "To-do", hint: "Track a task", keywords: ["task", "checkbox", "check", "[]"] },
  { id: "toggle", label: "Toggle", hint: "Hide content inside", keywords: ["collapse", "expand", "details"] },
  { id: "quote", label: "Quote", hint: "Quote someone", keywords: ["blockquote", ">"] },
  { id: "callout", label: "Callout", hint: "Make it stand out", keywords: ["note", "info", "tip", "aside"] },
  { id: "code", label: "Code", hint: "A code block", keywords: ["snippet", "pre", "```"] },
  { id: "divider", label: "Divider", hint: "Separate sections", keywords: ["rule", "line", "hr", "---"] },
  { id: "table", label: "Table", hint: "Rows and columns", keywords: ["grid", "cells"] },
  { id: "image", label: "Image", hint: "Show an image from a link", keywords: ["picture", "photo", "url"], asks: "url" },
  { id: "linkCard", label: "Link card", hint: "A link shown as a card", keywords: ["bookmark", "url", "web", "embed"], asks: "url" },
  { id: "pageLink", label: "Link to page", hint: "Link another page here", keywords: ["page", "reference", "subpage"], asks: "page" },
];

/** Uploading files (M4 PR 1): listed only where the editor can upload, after Image. */
export const UPLOAD_ITEM: SlashItem = { id: "upload", label: "Upload", hint: "An image or file from your computer", keywords: ["file", "attachment", "image", "picture", "photo", "pdf"], asks: "file" };

/**
 * Asks AI about the text above (M6 PR 1), where the workspace has AI. Listed last, with only its own words to find it
 * by, so "/" and Enter, or "/t" for Text, do what they did before AI came.
 */
export const AI_ITEM: SlashItem = { id: "ai", label: "Ask AI", hint: "Work on the text above with AI", keywords: ["ai", "assist"], asks: "ai" };

/** What a table's cell lists (decision 0205): a cell holds only paragraphs, so none of the blocks could go there. */
function cellItems(state: EditorState): SlashItem[] {
  return (["row", "column"] as const).flatMap((line) =>
    tableActions(state, line).map(({ id, full }) => ({ id, label: full, hint: "In this table", keywords: id.endsWith("-delete") ? ["remove"] : id.endsWith("-before") || id.endsWith("-after") ? ["add", "new"] : [] })),
  );
}

/** Items whose label or keywords start with the query, ignoring case; the order stays fixed. */
export function filterSlashItems(query: string, uploads = false, ai = false, inCell: readonly SlashItem[] = []): SlashItem[] {
  const listed = inCell.length > 0 ? inCell : uploads ? SLASH_ITEMS.flatMap((item) => (item.id === "image" ? [item, UPLOAD_ITEM] : [item])) : SLASH_ITEMS;
  const all = ai ? [...listed, AI_ITEM] : listed;
  const q = query.trim().toLowerCase();
  if (q === "") return [...all];
  return all.filter((item) => item.label.toLowerCase().split(/\s+/).some((word) => word.startsWith(q)) || item.label.toLowerCase().startsWith(q) || item.keywords.some((k) => k.startsWith(q)));
}

export type SlashState =
  | { active: false; dismissedAt: number | null }
  | { active: true; from: number; to: number; query: string; items: SlashItem[]; index: number; asking: SlashItemId | null; dismissedAt: null };

type SlashMeta = { move: 1 | -1 } | { index: number } | { close: true } | { ask: SlashItemId | null };

export const slashKey = new PluginKey<SlashState>("slash");
const QUERY = /^\/([^\s/]{0,30})$/;
const INACTIVE: SlashState = { active: false, dismissedAt: null };

/** Where the menu would open: a paragraph holding only "/query", with the cursor at its end. */
function trigger(state: EditorState): { from: number; to: number; query: string } | null {
  const { $from, empty } = state.selection;
  if (!empty || $from.parent.type.name !== "paragraph" || $from.parentOffset !== $from.parent.content.size) return null;
  const match = QUERY.exec($from.parent.textContent);
  return match === null ? null : { from: $from.start(), to: $from.pos, query: match[1]! };
}

function next(prev: SlashState, meta: SlashMeta | undefined, state: EditorState, uploads: boolean, ai: boolean): SlashState {
  const found = trigger(state);
  if (found === null) return INACTIVE;
  if (meta !== undefined && "close" in meta) return { active: false, dismissedAt: found.from };
  if (!prev.active && prev.dismissedAt === found.from) return prev;
  const items = filterSlashItems(found.query, uploads, ai, cellItems(state));
  const same = prev.active && prev.from === found.from && prev.query === found.query;
  let index = same ? prev.index : 0;
  let asking = prev.active && prev.from === found.from ? prev.asking : null;
  if (meta !== undefined && "move" in meta && items.length > 0) index = (index + meta.move + items.length) % items.length;
  if (meta !== undefined && "index" in meta) index = meta.index;
  if (meta !== undefined && "ask" in meta) asking = meta.ask;
  return { active: true, ...found, items, index: Math.min(index, Math.max(0, items.length - 1)), asking, dismissedAt: null };
}

export const slashState = (state: EditorState): SlashState => slashKey.getState(state) ?? INACTIVE;

/** Takes the "/query" away, leaving the empty line it was typed on, and so closes the menu. */
export function takeSlashQuery(editor: Editor): boolean {
  const menu = slashState(editor.state);
  if (!menu.active) return false;
  editor.view.dispatch(editor.state.tr.delete(menu.from, menu.to));
  return true;
}

/** Change the menu: move the highlight, highlight an item, close it, or start or stop asking for an image's URL. */
export function setSlash(editor: Editor, meta: SlashMeta): void {
  editor.view.dispatch(editor.state.tr.setMeta(slashKey, meta));
}

/**
 * Turns the "/query" paragraph into the chosen block. An image needs a web URL. Returns false, changing nothing, when
 * the block can't go where the paragraph is (a divider as a list item's first block, say) or the URL isn't http(s).
 */
export function runSlashItem(editor: Editor, id: SlashItemId, options: { url?: string; alt?: string; pageId?: string } = {}): boolean {
  const menu = slashState(editor.state);
  if (!menu.active) return false;
  if ((id === "image" || id === "linkCard") && !isWebUrl(options.url)) return false;
  if (id === "pageLink" && (typeof options.pageId !== "string" || options.pageId.trim() === "")) return false;
  const { schema } = editor;
  const n = schema.nodes;
  const paragraph = () => n["paragraph"]!.create();

  // The paragraph is empty once "/query" goes; these replace it with new blocks and put the cursor in one of them.
  const inCell = cellAt(editor.state.doc.resolve(menu.from));
  if (inCell !== null) {
    if (!menu.items.some((item) => item.id === id && item.asks === undefined)) return false;
    // The line the menu was opened on goes, unless it is the cell's only one.
    const $line = editor.state.doc.resolve(menu.from);
    const tr = editor.state.tr;
    if ($line.node(inCell.cellDepth).childCount > 1) {
      tr.delete($line.before(), $line.after());
      tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min($line.before(), tr.doc.content.size)), $line.index(inCell.cellDepth) === 0 ? 1 : -1));
    } else tr.delete(menu.from, menu.to);
    const done = tableChange(editor.state, id as TableActionId, tr);
    if (done === null) return false;
    editor.view.dispatch(done.scrollIntoView());
    return true;
  }
  const replaceWith = (blocks: PMNode[], cursorOffset: number, then: (tr: Transaction, start: number) => void = () => {}): boolean => {
    const tr = editor.state.tr.delete(menu.from, menu.to);
    const $at = tr.doc.resolve(menu.from);
    const parent = $at.node(-1);
    const index = $at.index(-1);
    const fragment = Fragment.fromArray(blocks);
    if (!parent.canReplace(index, index + 1, fragment)) return false;
    const start = $at.before();
    tr.replaceWith(start, $at.after(), fragment);
    tr.setSelection(TextSelection.near(tr.doc.resolve(start + cursorOffset)));
    then(tr, start);
    editor.view.dispatch(tr.scrollIntoView());
    return true;
  };
  // These keep the paragraph and change its type or wrap it. A chain dispatches even when a step fails, so check first.
  type Chain = ReturnType<Editor["chain"]>;
  const reshape = (change: (chain: Chain) => Chain): boolean => {
    const range = { from: menu.from, to: menu.to };
    if (!change(editor.can().chain().deleteRange(range) as unknown as Chain).run()) return false;
    return change(editor.chain().deleteRange(range)).run();
  };

  switch (id) {
    case "text":
      return reshape((c) => c);
    case "h1":
    case "h2":
    case "h3":
      return reshape((c) => c.setNode("heading", { level: Number(id.slice(1)) }));
    case "bullets":
      return reshape((c) => c.wrapIn("bulletList"));
    case "numbers":
      return reshape((c) => c.wrapIn("orderedList", { start: 1 }));
    case "todo":
      return reshape((c) => c.wrapIn("todo", { checked: false }));
    case "toggle":
      return reshape((c) => c.wrapIn("toggle"));
    case "quote":
      return reshape((c) => c.wrapIn("quote"));
    case "callout":
      return reshape((c) => c.wrapIn("callout", { icon: "💡" }));
    case "code":
      return reshape((c) => c.setNode("code", { language: null }));
    case "divider":
      return replaceWith([n["divider"]!.create(), paragraph()], 2);
    case "table": {
      const cell = () => n["tableCell"]!.create(null, paragraph());
      const row = () => n["tableRow"]!.create(null, [cell(), cell(), cell()]);
      return replaceWith([n["table"]!.create(null, [row(), row()]), paragraph()], 4);
    }
    case "image":
      return replaceWith([n["image"]!.create({ url: options.url, alt: options.alt ?? "" }), paragraph()], 2);
    case "linkCard":
      // The card is there at once, showing its address; its title is asked for and fills it in (link-previews.ts).
      return replaceWith([n["linkCard"]!.create({ url: options.url, title: null }), paragraph()], 2, askForTitle);
    case "pageLink":
      return replaceWith([n["pageLink"]!.create({ pageId: options.pageId }), paragraph()], 2);
    case "upload":
      // Files come from a picker and take a while to store: attachments.ts's uploadFromSlash makes their blocks.
      return false;
    case "ai":
    default:
      // A table's own are only in its cells, above.
      // The app opens its AI panel on the text above: takeSlashQuery clears the line first.
      return false;
  }
}

/**
 * `uploads`: list the Upload item; the app turns it on where the reader can add files. `ai`: whether to list Ask AI,
 * asked each time the menu changes, since whether the workspace has AI is learned after the page opens.
 */
export const SlashCommands = Extension.create<{ uploads: boolean; ai: () => boolean }>({
  name: "slashCommands",
  addOptions: () => ({ uploads: false, ai: () => false }),

  addProseMirrorPlugins() {
    const editor = this.editor;
    const { uploads, ai } = this.options;
    return [
      new Plugin<SlashState>({
        key: slashKey,
        state: {
          init: () => INACTIVE,
          apply: (tr, prev, _old, state) => next(prev, tr.getMeta(slashKey) as SlashMeta | undefined, state, uploads, ai()),
        },
        props: {
          handleKeyDown(view, event) {
            const menu = slashState(view.state);
            if (!menu.active || menu.asking !== null) return false;
            if (event.key === "Escape") {
              setSlash(editor, { close: true });
              return true;
            }
            if (menu.items.length === 0) return false;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              setSlash(editor, { move: event.key === "ArrowDown" ? 1 : -1 });
              return true;
            }
            if (event.key === "Enter" || event.key === "Tab") {
              const item = menu.items[menu.index]!;
              if (item.asks !== undefined) setSlash(editor, { ask: item.id });
              else runSlashItem(editor, item.id);
              return true;
            }
            return false;
          },
        },
      }),
    ];
  },
});
