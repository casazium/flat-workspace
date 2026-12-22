import { Extension, type Editor } from "@tiptap/core";
import { NodeSelection, Plugin, PluginKey, TextSelection } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { isEmptyPage } from "./format.ts";

/**
 * Moving blocks (M1 plan, step 7b). A handle appears beside the top-level block under the pointer; dragging it selects
 * the block and hands it to ProseMirror's own drag and drop, which moves it on drop. Mod-Shift-Up and Mod-Shift-Down move
 * the block holding the cursor without a mouse. A move keeps the block and its id; nothing else in the body changes.
 */
export const dragKey = new PluginKey("dragHandle");

/** The start of the top-level block containing `pos`, or null outside any block. */
export function topBlockAt(view: EditorView, pos: number): number | null {
  const doc = view.state.doc;
  if (pos < 0 || pos > doc.content.size) return null;
  const $pos = doc.resolve(pos);
  if ($pos.depth === 0) return pos < doc.content.size && doc.nodeAt(pos) !== null ? pos : null;
  return $pos.before(1);
}

/** Selects the block at `blockPos` and makes it the drag ProseMirror will move on drop. */
export function startDrag(view: EditorView, blockPos: number, event: DragEvent): boolean {
  const node = view.state.doc.nodeAt(blockPos);
  if (node === null || !view.editable) return false;
  const selection = NodeSelection.create(view.state.doc, blockPos);
  view.dispatch(view.state.tr.setSelection(selection));
  const slice = selection.content();
  const { dom, text } = view.serializeForClipboard(slice);
  if (event.dataTransfer !== null) {
    event.dataTransfer.clearData();
    event.dataTransfer.setData("text/html", dom.innerHTML);
    event.dataTransfer.setData("text/plain", text);
    event.dataTransfer.effectAllowed = "copyMove";
    const blockDom = view.nodeDOM(blockPos);
    if (blockDom instanceof HTMLElement) event.dataTransfer.setDragImage(blockDom, 0, 0);
  }
  view.dragging = { slice, move: true };
  return true;
}

/** Swaps the top-level block holding the cursor with the one above (-1) or below (1), keeping the cursor in it. */
export function moveBlock(editor: Editor, direction: 1 | -1): boolean {
  const { state } = editor;
  const { $from, from } = state.selection;
  if ($from.depth === 0 && !(state.selection instanceof NodeSelection)) return false;
  const index = $from.index(0);
  const doc = state.doc;
  const other = index + direction;
  if (other < 0 || other >= doc.childCount) return false;
  let start = 0;
  for (let i = 0; i < Math.min(index, other); i++) start += doc.child(i).nodeSize;
  const first = doc.child(Math.min(index, other));
  const second = doc.child(Math.max(index, other));
  const blockStart = direction === -1 ? start + first.nodeSize : start;
  const offset = from - blockStart;
  const tr = state.tr.replaceWith(start, start + first.nodeSize + second.nodeSize, [second, first]);
  const newStart = direction === -1 ? start : start + second.nodeSize;
  const target = newStart + offset;
  tr.setSelection(state.selection instanceof NodeSelection ? NodeSelection.create(tr.doc, newStart) : TextSelection.create(tr.doc, target));
  editor.view.dispatch(tr.scrollIntoView());
  return true;
}

/** Six dots, as the app's own "grip" icon (apps/web, ui/Icon.tsx): this package has no part in the app's components. */
function grip(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "glyph");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "currentColor");
  for (const cy of ["3.5", "8", "12.5"])
    for (const cx of ["6", "10"]) {
      const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      dot.setAttribute("cx", cx);
      dot.setAttribute("cy", cy);
      dot.setAttribute("r", "1.2");
      svg.append(dot);
    }
  return svg;
}

class HandleView {
  private readonly handle: HTMLDivElement;
  private block: number | null = null;
  private readonly host: HTMLElement;
  private readonly view: EditorView;

  constructor(view: EditorView) {
    this.view = view;
    this.host = view.dom.parentElement ?? view.dom;
    this.handle = document.createElement("div");
    this.handle.className = "drag-handle";
    this.handle.draggable = true;
    this.handle.contentEditable = "false";
    this.handle.setAttribute("aria-hidden", "true");
    this.handle.append(grip());
    this.handle.hidden = true;
    this.host.append(this.handle);
    view.dom.addEventListener("mousemove", this.onMove);
    view.dom.addEventListener("mouseleave", this.onLeave);
    this.handle.addEventListener("dragstart", this.onDragStart);
    this.handle.addEventListener("dragend", this.onLeave);
  }

  private readonly onMove = (event: MouseEvent) => {
    const at = this.view.posAtCoords({ left: event.clientX, top: event.clientY });
    const block = at === null ? null : topBlockAt(this.view, at.inside >= 0 ? at.inside : at.pos);
    this.show(block);
  };

  private readonly onLeave = (event: Event) => {
    if (event.type === "mouseleave" && (event as MouseEvent).relatedTarget === this.handle) return;
    this.show(null);
  };

  private readonly onDragStart = (event: DragEvent) => {
    if (this.block === null || !startDrag(this.view, this.block, event)) event.preventDefault();
  };

  show(block: number | null): void {
    // Not on an empty page, where its one empty line has nothing to move.
    this.block = this.view.editable && !isEmptyPage(this.view.state.doc) ? block : null;
    const dom = this.block === null ? null : this.view.nodeDOM(this.block);
    if (!(dom instanceof HTMLElement)) {
      this.handle.hidden = true;
      return;
    }
    const hostBox = this.host.getBoundingClientRect();
    const box = dom.getBoundingClientRect();
    this.handle.style.top = `${box.top - hostBox.top}px`;
    this.handle.hidden = false;
  }

  update(view: EditorView, previous: { doc: unknown }): void {
    // After an edit the hovered block may have moved; hide until the pointer moves again.
    if (!this.view.editable || view.state.doc !== previous.doc) this.show(null);
  }

  destroy(): void {
    this.view.dom.removeEventListener("mousemove", this.onMove);
    this.view.dom.removeEventListener("mouseleave", this.onLeave);
    this.handle.remove();
  }
}

export const DragHandle = Extension.create({
  name: "dragHandle",
  addKeyboardShortcuts() {
    return {
      "Mod-Shift-ArrowUp": () => moveBlock(this.editor, -1),
      "Mod-Shift-ArrowDown": () => moveBlock(this.editor, 1),
    };
  },
  addProseMirrorPlugins() {
    return [new Plugin({ key: dragKey, view: (view) => new HandleView(view) })];
  },
});

/** For tests: the handle view of an editor, to drive hover without layout. */
export const handleOf = (view: EditorView): { show: (block: number | null) => void } | undefined =>
  (view as unknown as { pluginViews: unknown[] }).pluginViews.find((v): v is HandleView => v instanceof HandleView);
