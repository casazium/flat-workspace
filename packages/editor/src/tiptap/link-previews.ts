import { Extension, type Editor } from "@tiptap/core";
import { Fragment, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { isWebUrl } from "../validate.ts";

/**
 * Link cards' titles (M1b PR 3; docs/design/m1b-workspace.md, "Link previews"; decision 0074).
 *
 * - A card made from the "/" menu, or from a pasted link, asks the app for its page's title once. The title is written
 *   into the card as this person's edit, but not as a step to undo: the card was there from the first moment, and the
 *   title only fills it in. A card that changed meanwhile (another address, a title of its own, gone) is left alone.
 * - Pasting a lone web address makes a link, as a pasted link always should. Where the link is the whole paragraph,
 *   the app may offer to show it as a card; Mod-Enter takes it too. The offer goes on the next key (a modifier alone
 *   isn't one) or when the editor loses focus. Other changes, such as the block's new id or a collaborator's edit,
 *   move it with the text, and it's checked again when taken.
 * - A card without a title has a "Get title" button, shown only where the editor can ask (an editable page, previews
 *   on), so a card made offline can ask again.
 *
 * The editor never fetches anything itself: `title` is the app's, and answers null when there's no title.
 */
export type LinkTitle = (url: string) => Promise<string | null>;

export type LinkOffer = { from: number; to: number; url: string };
type Ask = { pos: number };
type State = { seq: number; asks: Ask[]; offer: LinkOffer | null };
type Meta = { ask?: number; offer?: LinkOffer | null };

export const linkPreviewsKey = new PluginKey<State>("linkPreviews");

/** The DOM event a card's "Get title" button sends; `done` is told whether a title came. */
export const ASK_EVENT = "link-card-ask";
export type AskDetail = { done: (titled: boolean) => void };

/** Marks the link card at `pos` in `tr`'s document as one to ask a title for, once the transaction is applied. */
export function askForTitle(tr: Transaction, pos: number): Transaction {
  return tr.setMeta(linkPreviewsKey, { ...(tr.getMeta(linkPreviewsKey) as Meta | undefined), ask: pos } satisfies Meta);
}

/** The offer to show a pasted link as a card, or null. */
export function linkOffer(state: EditorState): LinkOffer | null {
  return linkPreviewsKey.getState(state)?.offer ?? null;
}

function dismiss(view: EditorView): void {
  if (linkOffer(view.state) !== null) view.dispatch(view.state.tr.setMeta(linkPreviewsKey, { offer: null } satisfies Meta));
}

export function dismissLinkOffer(editor: Editor): void {
  dismiss(editor.view);
}

/** Keys that don't end the offer: a modifier alone. */
const MODIFIERS = new Set(["Shift", "Control", "Meta", "Alt", "AltGraph", "CapsLock", "Fn"]);

function accept(view: EditorView): boolean {
  const offer = linkOffer(view.state);
  if (offer === null) return false;
  const { doc, schema } = view.state;
  // The offer moved with any change since the paste, so check its paragraph still holds the link alone.
  const paragraph = doc.nodeAt(offer.from);
  const same = paragraph?.type.name === "paragraph" && paragraph.textContent === offer.url && offer.to === offer.from + paragraph.nodeSize;
  const $at = doc.resolve(offer.from);
  const card = schema.nodes["linkCard"]!.create({ url: offer.url, title: null });
  const blocks = Fragment.from([card, schema.nodes["paragraph"]!.create()]);
  if (!same || !view.editable || !$at.parent.canReplace($at.index(), $at.index() + 1, blocks)) {
    dismiss(view);
    return false;
  }
  const tr = view.state.tr.replaceWith(offer.from, offer.to, blocks);
  tr.setSelection(TextSelection.near(tr.doc.resolve(offer.from + card.nodeSize + 1)));
  tr.setMeta(linkPreviewsKey, { ask: offer.from, offer: null } satisfies Meta);
  view.dispatch(tr.scrollIntoView());
  return true;
}

/** Turns the offered paragraph into a card, asking for its title. False, changing nothing, where a card can't go. */
export function acceptLinkOffer(editor: Editor): boolean {
  return accept(editor.view);
}

/** The position of the block with this id, or null. */
function findBlock(doc: PMNode, id: string): { pos: number; node: PMNode } | null {
  let found: { pos: number; node: PMNode } | null = null;
  doc.descendants((node, pos) => {
    if (found !== null) return false;
    if (node.attrs["id"] === id) found = { pos, node };
    return found === null;
  });
  return found;
}

export const LinkPreviews = Extension.create<{ title: LinkTitle | null }>({
  name: "linkPreviews",
  addOptions: () => ({ title: null }),

  addProseMirrorPlugins() {
    const { title } = this.options;
    // Cards being asked about, with whoever waits for the answer: a click while the first ask runs waits for it.
    const asking = new Map<string, Array<(titled: boolean) => void>>();

    /** Asks for the title of the card with this id, and writes it in if the card is still waiting for one. */
    const request = (view: EditorView, id: string, url: string, done: (titled: boolean) => void = () => {}) => {
      if (title === null) return done(false);
      const waiting = asking.get(id);
      if (waiting !== undefined) return void waiting.push(done);
      const waiters = [done];
      asking.set(id, waiters);
      const write = (found: string | null): boolean => {
        if (view.isDestroyed || found === null) return false;
        const card = findBlock(view.state.doc, id);
        if (card?.node.type.name !== "linkCard" || card.node.attrs["url"] !== url || card.node.attrs["title"] !== null || !view.editable) return false;
        view.dispatch(view.state.tr.setNodeAttribute(card.pos, "title", found).setMeta("addToHistory", false));
        return true;
      };
      title(url)
        .catch(() => null)
        .then((found) => {
          asking.delete(id);
          const titled = write(found);
          for (const tell of waiters) tell(titled);
        });
    };

    return [
      new Plugin<State>({
        key: linkPreviewsKey,
        state: {
          init: () => ({ seq: 0, asks: [], offer: null }),
          apply(tr, prev): State {
            const meta = tr.getMeta(linkPreviewsKey) as Meta | undefined;
            let { seq, asks, offer } = prev;
            if (tr.docChanged) {
              asks = asks.map((a) => ({ pos: tr.mapping.map(a.pos) }));
              if (offer !== null) {
                const from = tr.mapping.mapResult(offer.from, 1);
                const to = tr.mapping.mapResult(offer.to, -1);
                offer = from.deleted || to.deleted || to.pos <= from.pos ? null : { from: from.pos, to: to.pos, url: offer.url };
              }
            }
            if (meta?.ask !== undefined) {
              seq += 1;
              asks = [{ pos: meta.ask }];
            }
            if (meta !== undefined && "offer" in meta) offer = meta.offer ?? null;
            return seq === prev.seq && asks === prev.asks && offer === prev.offer ? prev : { seq, asks, offer };
          },
        },
        view() {
          let seen = 0;
          return {
            update(view) {
              const state = linkPreviewsKey.getState(view.state)!;
              if (state.seq === seen) return;
              seen = state.seq;
              for (const { pos } of state.asks) {
                const card = view.state.doc.nodeAt(pos);
                const id = card?.attrs["id"];
                if (card?.type.name === "linkCard" && card.attrs["title"] === null && typeof id === "string") request(view, id, card.attrs["url"] as string);
              }
            },
          };
        },
        props: {
          attributes: (): Record<string, string> => (title === null ? {} : { "data-link-titles": "on" }),
          handlePaste(view, event, slice) {
            // Files are the attachments' to upload.
            const data = event.clipboardData;
            if (data === null || (data.files?.length ?? 0) > 0 || typeof data.getData !== "function") return false;
            const text = data.getData("text/plain").trim();
            if (text === "" || /\s/.test(text) || !isWebUrl(text) || !view.editable) return false;
            // A picture, file or mention copied with the address isn't in the plain text: the paste keeps it.
            let more = false;
            slice?.content.descendants((node) => void (more ||= node.isLeaf && !node.isText && node.type.name !== "hardBreak"));
            if (more) return false;
            const { state } = view;
            const link = state.schema.marks["link"]!;
            if (!state.selection.$from.parent.type.allowsMarkType(link) || !state.selection.$from.sameParent(state.selection.$to)) return false;
            const tr = state.tr.replaceSelectionWith(state.schema.text(text, [link.create({ href: text })]), false);
            const $end = tr.selection.$from;
            const paragraph = $end.parent;
            const whole = paragraph.type.name === "paragraph" && paragraph.childCount === 1 && paragraph.textContent === text;
            tr.setMeta(linkPreviewsKey, { offer: whole && title !== null ? { from: $end.before(), to: $end.after(), url: text } : null } satisfies Meta);
            view.dispatch(tr.scrollIntoView());
            return true;
          },
          handleKeyDown(view, event) {
            if (linkOffer(view.state) === null || MODIFIERS.has(event.key)) return false;
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) return accept(view);
            dismiss(view);
            return false;
          },
          handleDOMEvents: {
            blur: (view) => {
              dismiss(view);
              return false;
            },
            [ASK_EVENT]: (view, event) => {
              const detail = (event as CustomEvent<AskDetail>).detail;
              const dom = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-type='link-card']");
              const id = dom?.dataset["id"];
              const card = id === undefined || id === "" ? null : findBlock(view.state.doc, id);
              if (card === null || card.node.type.name !== "linkCard" || !view.editable) {
                detail?.done(false);
                return true;
              }
              request(view, id!, card.node.attrs["url"] as string, detail?.done);
              return true;
            },
          },
        },
      }),
    ];
  },
});
