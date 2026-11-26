import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView, type NodeView, type NodeViewConstructor } from "@tiptap/pm/view";

/**
 * Partial mounting (M1 plan, step 9; docs/design/partial-mounting.md). On a long page, top-level blocks past a budget
 * start dormant: their plain text in one element, sized by `content-visibility`, instead of ProseMirror's full DOM.
 * A block wakes, and renders fully, as it nears the viewport or the selection. Which blocks are awake is kept as node
 * decorations, so it follows the blocks through every edit; waking changes a decoration, and ProseMirror re-renders
 * just that block. The document, the Yjs binding, undo and block ids are the same whether a block is awake or not.
 */
export const partialKey = new PluginKey<PartialState>("partialMount");

/** Blocks rendered in full from the start; a page with no more than this renders entirely, as before. */
export const DEFAULT_BUDGET = 200;
/** Blocks woken on each side of the one the selection enters, so arrow keys land in real content. */
export const NEIGHBOURS = 2;

/** `decided`: whether the page is long was settled. The editor starts on a placeholder and the Yjs binding fills it in
 * one transaction, so the decision waits for the first change to the document. */
/** `decided`: whether the page is long was settled. The editor starts on a placeholder and the Yjs binding fills it in
 * one transaction, so the decision waits for the first change to the document. `dormant` marks the sleeping blocks:
 * a node view tells from its own decorations whether to sleep, without looking up its position, which is linear in
 * the page's length and made mounting quadratic. */
type PartialState = { active: boolean; decided: boolean; dormant: DecorationSet };
type PartialMeta = { wake: number[] };

const isDormant = (decorations: readonly Decoration[]) => decorations.some((d) => (d.spec as { dormant?: boolean }).dormant === true);

function dormantAt(pos: number, node: PMNode): Decoration {
  return Decoration.node(pos, pos + node.nodeSize, {}, { dormant: true });
}

/** Starts of the top-level blocks the selection touches, with their neighbours, found without scanning the page. */
function selectedStarts(state: EditorState): number[] {
  const doc = state.doc;
  const blockStart = (pos: number): { index: number; start: number } => {
    const $pos = doc.resolve(pos);
    const index = $pos.index(0);
    return { index, start: $pos.depth === 0 ? pos : $pos.before(1) };
  };
  const first = blockStart(state.selection.from);
  const last = blockStart(state.selection.to);
  const starts: number[] = [];
  let pos = first.start;
  for (let i = first.index - 1; i >= Math.max(0, first.index - NEIGHBOURS); i--) {
    pos -= doc.child(i).nodeSize;
    starts.push(pos);
  }
  pos = first.start;
  for (let i = first.index; i <= Math.min(doc.childCount - 1, last.index + NEIGHBOURS); i++) {
    starts.push(pos);
    pos += doc.child(i).nodeSize;
  }
  return starts;
}

/** Removes the dormant mark from the blocks starting at the given positions. */
function wake(set: DecorationSet, starts: readonly number[]): DecorationSet {
  if (starts.length === 0) return set;
  const wanted = new Set(starts);
  const found = set.find(Math.min(...starts), Math.max(...starts) + 1, (spec) => spec.dormant === true).filter((d) => wanted.has(d.from));
  return found.length === 0 ? set : set.remove(found);
}

export function initialState(doc: PMNode, budget: number, decided = true): PartialState {
  if (doc.childCount <= budget) return { active: false, decided, dormant: DecorationSet.empty };
  const marks: Decoration[] = [];
  doc.forEach((node, offset, index) => {
    if (index >= budget) marks.push(dormantAt(offset, node));
  });
  return { active: true, decided: true, dormant: DecorationSet.create(doc, marks) };
}

/** Wakes top-level blocks by their start positions; for the viewport observer, and for tests. */
export function wakeBlocks(view: EditorView, starts: number[]): void {
  view.dispatch(view.state.tr.setMeta(partialKey, { wake: starts } satisfies PartialMeta));
}

/** Plain text of a block, as a dormant block shows it; separate paragraphs on separate lines. */
const dormantText = (node: PMNode) => node.textBetween(0, node.content.size, "\n", " ");

/**
 * A dormant top-level block: its text in a div, which the browser can skip laying out while off screen. It has no
 * content DOM, so ProseMirror builds nothing inside it. It wakes when it enters the observed margin.
 */
function dormantView(node: PMNode, observe: (dom: HTMLElement, getPos: () => number | undefined) => () => void, getPos: () => number | undefined): NodeView {
  let current = node;
  const dom = document.createElement("div");
  dom.className = "dormant";
  dom.dataset["type"] = node.type.name;
  if (typeof node.attrs["id"] === "string") dom.dataset["id"] = node.attrs["id"];
  dom.textContent = dormantText(node);
  const stop = observe(dom, getPos);
  return {
    dom,
    update(next, decorations) {
      if (next.type !== current.type || !isDormant(decorations)) return false;
      current = next;
      // A remote edit to a dormant block: show its new text, still without building its DOM.
      dom.textContent = dormantText(next);
      return true;
    },
    ignoreMutation: () => true,
    destroy: stop,
  };
}

export type PartialOptions = {
  /** Blocks rendered in full at mount. */
  budget: number;
  /** How far beyond the viewport a block wakes, as an IntersectionObserver root margin. */
  margin: string;
  /** Views of awake blocks by node type: our editing views (to-dos, toggles, links, mentions). */
  views: Record<string, NodeViewConstructor>;
};

export const PartialMount = Extension.create<PartialOptions>({
  name: "partialMount",

  addOptions() {
    return { budget: DEFAULT_BUDGET, margin: "200% 0px", views: {} };
  },

  addProseMirrorPlugins() {
    const { budget, margin, views } = this.options;
    let observer: IntersectionObserver | null = null;
    const watched = new Map<Element, () => number | undefined>();
    let currentView: EditorView | null = null;

    const observe = (dom: HTMLElement, getPos: () => number | undefined) => {
      watched.set(dom, getPos);
      observer?.observe(dom);
      return () => {
        watched.delete(dom);
        observer?.unobserve(dom);
      };
    };

    // Every block type goes through here first. Top-level blocks that aren't awake are dormant; everything else gets its
    // usual view (ours where we have one, ProseMirror's default otherwise).
    const nodeViews: Record<string, NodeViewConstructor> = {};
    const blockTypes = new Set<string>();
    return [
      new Plugin<PartialState>({
        key: partialKey,
        state: {
          init: (_config, state) => {
            state.doc.type.schema.spec.nodes.forEach((name, spec) => {
              if (spec.group?.split(" ").includes("block") === true) blockTypes.add(name);
            });
            for (const name of new Set([...blockTypes, ...Object.keys(views)])) {
              nodeViews[name] = (node, view, getPos, decorations, inner) => {
                // Only top-level blocks ever carry the dormant mark, so no position lookup is needed here.
                if (isDormant(decorations)) return dormantView(node, observe, getPos as () => number | undefined);
                const own = views[name];
                return own === undefined ? (undefined as unknown as NodeView) : own(node, view, getPos, decorations, inner);
              };
            }
            return initialState(state.doc, budget, false);
          },
          apply(tr: Transaction, prev, _old, state) {
            // The first change brings the real body (or is the first edit of a new page): decide once, then keep it, so a
            // page that grows past the budget while being written stays fully rendered.
            let dormant: DecorationSet;
            if (!prev.decided) {
              if (!tr.docChanged) return prev;
              const decided = initialState(state.doc, budget, true);
              if (!decided.active) return decided;
              // Already placed on the new document: nothing to map.
              dormant = decided.dormant;
            } else if (!prev.active) {
              return prev;
            } else {
              dormant = prev.dormant.map(tr.mapping, tr.doc);
            }
            const meta = tr.getMeta(partialKey) as PartialMeta | undefined;
            if (meta !== undefined) dormant = wake(dormant, meta.wake);
            // The selection never sits in a dormant block: wake it, and its neighbours, before it renders.
            dormant = wake(dormant, selectedStarts(state));
            return { active: true, decided: true, dormant };
          },
        },
        props: {
          decorations: (state) => partialKey.getState(state)?.dormant,
          nodeViews,
        },
        view(view) {
          currentView = view;
          if (typeof IntersectionObserver !== "undefined") {
            observer = new IntersectionObserver(
              (entries) => {
                const starts = entries.filter((e) => e.isIntersecting).flatMap((e) => {
                  const pos = watched.get(e.target)?.();
                  return pos === undefined ? [] : [pos];
                });
                if (starts.length > 0 && currentView !== null) wakeBlocks(currentView, starts);
              },
              { root: null, rootMargin: margin },
            );
            for (const dom of watched.keys()) observer.observe(dom);
          }
          return {
            destroy() {
              observer?.disconnect();
              observer = null;
              currentView = null;
            },
          };
        },
      }),
    ];
  },
});

/** For tests and the benchmark: how many top-level blocks are rendered dormant. */
export const dormantCount = (view: EditorView): number => view.dom.querySelectorAll(":scope > .dormant").length;
