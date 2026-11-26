import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { EditorView, NodeView } from "@tiptap/pm/view";

/**
 * How to-dos and toggles look while editing (M1 plan, step 7). The stored format doesn't change: a to-do's box writes
 * its `checked` attribute, and a toggle's open or closed state is only on this screen, like a scroll position.
 * Node views render from scratch whenever asked, as partial mounting needs (docs/design/partial-mounting.md).
 */
export const blockViewsKey = new PluginKey("blockViews");

function setId(dom: HTMLElement, node: PMNode): void {
  const id = node.attrs["id"] as string | null;
  if (id === null) delete dom.dataset["id"];
  else dom.dataset["id"] = id;
}

/** A to-do: a real checkbox beside its content. Read-only editors show the box but don't change it. */
export function todoView(initial: PMNode, view: EditorView, getPos: () => number | undefined): NodeView {
  let node = initial;
  const dom = document.createElement("div");
  dom.dataset["type"] = "todo";
  const label = document.createElement("span");
  label.contentEditable = "false";
  label.className = "todo-box";
  const box = document.createElement("input");
  box.type = "checkbox";
  box.setAttribute("aria-label", "Done");
  label.append(box);
  const content = document.createElement("div");
  content.className = "todo-content";
  dom.append(label, content);
  const render = () => {
    box.checked = node.attrs["checked"] === true;
    dom.dataset["checked"] = String(box.checked);
    setId(dom, node);
  };
  render();
  box.addEventListener("mousedown", (event) => event.preventDefault());
  box.addEventListener("change", () => {
    const pos = getPos();
    if (!view.editable || pos === undefined) {
      box.checked = node.attrs["checked"] === true;
      return;
    }
    view.dispatch(view.state.tr.setNodeAttribute(pos, "checked", box.checked));
  });
  return {
    dom,
    contentDOM: content,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      render();
      return true;
    },
    stopEvent: (event) => label.contains(event.target as Node),
    ignoreMutation: (mutation) => !content.contains(mutation.target),
  };
}

/** A toggle: its first paragraph is the summary; the rest shows when it's open. New and reloaded toggles start open. */
export function toggleView(initial: PMNode): NodeView {
  let node = initial;
  let open = true;
  const dom = document.createElement("div");
  dom.dataset["type"] = "toggle";
  const button = document.createElement("button");
  button.type = "button";
  button.contentEditable = "false";
  button.className = "toggle-button";
  const content = document.createElement("div");
  content.className = "toggle-content";
  dom.append(button, content);
  const render = () => {
    dom.dataset["open"] = String(open);
    button.textContent = "›";
    button.setAttribute("aria-expanded", String(open));
    button.setAttribute("aria-label", open ? "Collapse" : "Expand");
    setId(dom, node);
  };
  render();
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", () => {
    open = !open;
    render();
  });
  return {
    dom,
    contentDOM: content,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      render();
      return true;
    },
    stopEvent: (event) => event.target === button,
    ignoreMutation: (mutation) => !content.contains(mutation.target),
  };
}

export const BlockViews = Extension.create({
  name: "blockViews",
  addProseMirrorPlugins() {
    return [new Plugin({ key: blockViewsKey, props: { nodeViews: { todo: todoView, toggle: (node) => toggleView(node) } } })];
  },
});
