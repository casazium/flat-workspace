import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import type { NodeView } from "@tiptap/pm/view";
import { ASK_EVENT, type AskDetail } from "./link-previews.ts";
import { dateLabel, pageLabel, RefStore } from "./refs.ts";

/**
 * Views for page links, mentions and link cards (M1 plan, step 7b). Text is set with textContent only, so a title or
 * name can never become markup. Link cards show their title, or their host until they have one, and the link; a card
 * without a title has a "Get title" button, which the stylesheet shows only where the editor can ask (link-previews.ts).
 */
export type RefsOptions = { refs: RefStore; openPage: (pageId: string) => void };
export const refViewsKey = new PluginKey("refViews");

function linkTo(pageId: string, openPage: (id: string) => void): HTMLAnchorElement {
  const a = document.createElement("a");
  a.href = `/p/${encodeURIComponent(pageId)}`;
  a.addEventListener("click", (event) => {
    event.preventDefault();
    openPage(pageId);
  });
  return a;
}

export function pageLinkView(initial: PMNode, { refs, openPage }: RefsOptions): NodeView {
  let node = initial;
  const dom = document.createElement("div");
  dom.dataset["type"] = "page-link";
  const render = () => {
    const pageId = node.attrs["pageId"] as string;
    const page = refs.page(pageId);
    const a = linkTo(pageId, openPage);
    a.className = page === undefined ? "page-link missing" : "page-link";
    const icon = document.createElement("span");
    icon.className = "icon";
    icon.textContent = page?.icon ?? "📄";
    const title = document.createElement("span");
    title.textContent = pageLabel(page);
    a.append(icon, title);
    dom.replaceChildren(a);
    dom.dataset["page"] = pageId;
  };
  render();
  const off = refs.subscribe(render);
  return {
    dom,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      render();
      return true;
    },
    stopEvent: (event) => event.type === "click" || event.type === "mousedown",
    ignoreMutation: () => true,
    destroy: off,
  };
}

export function mentionView(initial: PMNode, { refs, openPage }: RefsOptions): NodeView {
  let node = initial;
  const dom = document.createElement("span");
  dom.dataset["type"] = "mention";
  const render = () => {
    const kind = node.attrs["kind"] as string;
    const target = node.attrs["targetId"] as string;
    dom.dataset["kind"] = kind;
    dom.className = "mention";
    if (kind === "page") {
      const a = linkTo(target, openPage);
      a.textContent = `${refs.page(target)?.icon ?? "📄"} ${pageLabel(refs.page(target))}`;
      dom.replaceChildren(a);
    } else if (kind === "user") {
      const member = refs.member(target);
      dom.replaceChildren(`@${member?.name ?? "Someone"}`);
      if (member === undefined) dom.className = "mention missing";
    } else {
      dom.replaceChildren(dateLabel(target));
    }
  };
  render();
  const off = refs.subscribe(render);
  return {
    dom,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      render();
      return true;
    },
    stopEvent: (event) => event.type === "click" && (event.target as Element).closest?.("a") !== null,
    ignoreMutation: () => true,
    destroy: off,
  };
}

/** The "Get title" button: asks once, says so while it does, and says when no title came. */
function askButton(): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "link-card-ask";
  button.textContent = "Get title";
  // Says when it's asking and what came back, to a screen reader too.
  button.setAttribute("aria-live", "polite");
  button.addEventListener("click", (event) => {
    event.preventDefault();
    // Disabled while it asks: a second click isn't a second request.
    button.disabled = true;
    button.textContent = "Getting title…";
    const done = (titled: boolean) => {
      if (titled || !button.isConnected) return;
      button.disabled = false;
      button.textContent = "No title found. Try again";
    };
    button.dispatchEvent(new CustomEvent<AskDetail>(ASK_EVENT, { bubbles: true, detail: { done } }));
  });
  return button;
}

export function linkCardView(initial: PMNode): NodeView {
  let node = initial;
  const dom = document.createElement("div");
  dom.dataset["type"] = "link-card";
  const render = () => {
    const url = node.attrs["url"] as string;
    dom.dataset["id"] = (node.attrs["id"] as string | null) ?? "";
    const a = document.createElement("a");
    a.className = "link-card";
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener noreferrer nofollow";
    a.referrerPolicy = "no-referrer";
    const title = document.createElement("strong");
    let host = url;
    try {
      host = new URL(url).host || url;
    } catch {
      // A mailto link has no host; show it as it is.
    }
    title.textContent = (node.attrs["title"] as string | null) ?? host;
    const link = document.createElement("span");
    link.textContent = url;
    a.append(title, link);
    dom.replaceChildren(a, ...(node.attrs["title"] === null ? [askButton()] : []));
  };
  render();
  return {
    dom,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      render();
      return true;
    },
    stopEvent: (event) => event.type === "click" || (event.target instanceof HTMLElement && event.target.closest(".link-card-ask") !== null),
    ignoreMutation: () => true,
  };
}

export const WorkspaceRefs = Extension.create<RefsOptions>({
  name: "workspaceRefs",
  addOptions() {
    return { refs: new RefStore(), openPage: () => {} };
  },
  addProseMirrorPlugins() {
    const options = this.options;
    return [
      new Plugin({
        key: refViewsKey,
        props: {
          nodeViews: {
            pageLink: (node) => pageLinkView(node, options),
            mention: (node) => mentionView(node, options),
            linkCard: (node) => linkCardView(node),
          },
        },
      }),
    ];
  },
});
