import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView, type NodeView, type NodeViewConstructor } from "@tiptap/pm/view";

/**
 * Partial mounting (M1 plan, step 9; docs/design/partial-mounting.md). On a long page, top-level blocks past a budget
 * start dormant: their plain text in one element, sized by `content-visibility`, instead of ProseMirror's full DOM.
 * A block wakes, and renders fully, as it nears the viewport or the selection. Which blocks sleep is kept as a set of
 * block ids, which follow the blocks through every edit; the transaction that wakes a block gives it a decoration for
 * that one update, so ProseMirror re-renders just that block. The document, the Yjs binding, undo and block ids are the
 * same whether a block is awake or not.
 */
export const partialKey = new PluginKey<PartialState>("partialMount");

/** Blocks rendered in full from the start; a page with no more than this renders entirely, as before. */
export const DEFAULT_BUDGET = 200;
/** Blocks woken on each side of the one the selection enters, so arrow keys land in real content. */
export const NEIGHBOURS = 2;

/**
 * `decided`: whether the page is long was settled. The editor starts on a placeholder and the Yjs binding fills it in
 * one transaction, so the decision waits for the first change to the document.
 * `dormant`: ids of the sleeping blocks. A node view tells from its own id whether to sleep, in constant time. (Earlier
 * versions marked the sleeping blocks with node decorations; ProseMirror scans a node's decorations once per child, so
 * thousands of them made mounting quadratic: about 200 ms on 5,000 blocks at a 4x CPU throttle.)
 * `waking`: the blocks this transaction woke, marked so ProseMirror redraws them; empty again on the next transaction.
 */
type PartialState = { active: boolean; decided: boolean; dormant: ReadonlySet<string>; waking: DecorationSet };
type PartialMeta = { wake: number[] };

const NONE: ReadonlySet<string> = new Set();
const idOf = (node: PMNode): string | undefined => (typeof node.attrs["id"] === "string" ? node.attrs["id"] : undefined);

/** Whether a block renders dormant in the given state. */
const sleeps = (state: EditorState, node: PMNode): boolean => {
  const id = idOf(node);
  return id !== undefined && partialKey.getState(state)?.dormant.has(id) === true;
};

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

/** Wakes the dormant blocks starting at the given positions: drops their ids, and marks them for one redraw. */
function wake(doc: PMNode, dormant: ReadonlySet<string>, starts: readonly number[]): { dormant: ReadonlySet<string>; marks: Decoration[] } {
  let next = dormant;
  const marks: Decoration[] = [];
  for (const pos of starts) {
    if (pos < 0 || pos >= doc.content.size) continue;
    const node = doc.nodeAt(pos);
    const id = node === null ? undefined : idOf(node);
    if (node === null || id === undefined || !next.has(id)) continue;
    if (next === dormant) next = new Set(dormant);
    (next as Set<string>).delete(id);
    marks.push(Decoration.node(pos, pos + node.nodeSize, {}, { waking: true }));
  }
  return { dormant: next, marks };
}

export function initialState(doc: PMNode, budget: number, decided = true): PartialState {
  if (doc.childCount <= budget) return { active: false, decided, dormant: NONE, waking: DecorationSet.empty };
  const dormant = new Set<string>();
  doc.forEach((node, _offset, index) => {
    const id = idOf(node);
    if (index >= budget && id !== undefined) dormant.add(id);
  });
  return { active: true, decided: true, dormant, waking: DecorationSet.empty };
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
function dormantView(
  node: PMNode,
  view: EditorView,
  observe: (dom: HTMLElement, getPos: () => number | undefined) => () => void,
  getPos: () => number | undefined,
): NodeView {
  let current = node;
  const dom = document.createElement("div");
  dom.className = "dormant";
  dom.dataset["type"] = node.type.name;
  if (typeof node.attrs["id"] === "string") dom.dataset["id"] = node.attrs["id"];
  dom.textContent = dormantText(node);
  const stop = observe(dom, getPos);
  return {
    dom,
    update(next) {
      if (next.type !== current.type || !sleeps(view.state, next)) return false;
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
                // Only top-level blocks' ids are ever dormant, so no position lookup is needed here.
                if (sleeps(view.state, node)) return dormantView(node, view, observe, getPos as () => number | undefined);
                const own = views[name];
                return own === undefined ? (undefined as unknown as NodeView) : own(node, view, getPos, decorations, inner);
              };
            }
            return initialState(state.doc, budget, false);
          },
          apply(tr: Transaction, prev, _old, state) {
            // The first change brings the real body (or is the first edit of a new page): decide once, then keep it, so a
            // page that grows past the budget while being written stays fully rendered.
            let base: PartialState;
            if (!prev.decided) {
              if (!tr.docChanged) return prev;
              base = initialState(state.doc, budget, true);
              if (!base.active) return base;
            } else if (!prev.active) {
              return prev;
            } else {
              base = prev;
            }
            const meta = tr.getMeta(partialKey) as PartialMeta | undefined;
            // The selection never sits in a dormant block: wake it, and its neighbours, before it renders.
            const starts = meta === undefined ? selectedStarts(state) : [...meta.wake, ...selectedStarts(state)];
            const { dormant, marks } = wake(state.doc, base.dormant, starts);
            const waking = marks.length === 0 ? DecorationSet.empty : DecorationSet.create(state.doc, marks);
            if (dormant === prev.dormant && waking === DecorationSet.empty && prev.waking === DecorationSet.empty && prev.decided) return prev;
            return { active: true, decided: true, dormant, waking };
          },
        },
        props: {
          decorations: (state) => partialKey.getState(state)?.waking,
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
