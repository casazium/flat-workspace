import type { AnyExtension } from "@tiptap/core";
import { BlockIds } from "./block-ids.ts";
import { DragHandle } from "./drag.ts";
import { EditingKeymap } from "./keymap.ts";
import { Mentions } from "./mentions.ts";
import { BlockViews, todoView, toggleView } from "./nodeviews.ts";
import { DEFAULT_BUDGET, PartialMount } from "./partial.ts";
import { RefStore } from "./refs.ts";
import { linkCardView, mentionView, pageLinkView, WorkspaceRefs } from "./refviews.ts";
import { MarkdownShortcuts } from "./shortcuts.ts";
import { SlashCommands } from "./slash.ts";

/**
 * `partial`: render long pages partially (step 9). It now measures faster than the full mount (docs/design/partial-mounting.md,
 * "Progress"), but stays off by default until the app turns it on and is checked with it; pass `{}` or a budget to turn it on.
 */
export type EditingOptions = { refs?: RefStore; openPage?: (pageId: string) => void; now?: () => Date; partial?: false | { budget?: number; margin?: string } };

/**
 * Everything the app's editor adds on top of our schema. The menus come first so their keys win while open; ids come
 * last, so they see every other change. `refs` supplies page titles and member names for links and mentions.
 */
export function editingExtensions({ refs = new RefStore(), openPage = () => {}, now = () => new Date(), partial = false }: EditingOptions = {}): AnyExtension[] {
  const refOptions = { refs, openPage };
  // With partial mounting on, it decides every block's view and hands awake blocks to ours, so the plugins that would
  // otherwise register those views are left out: two plugins claiming one node type would depend on plugin order.
  const partialMount =
    partial === false
      ? []
      : [
          PartialMount.configure({
            budget: partial.budget ?? DEFAULT_BUDGET,
            margin: partial.margin ?? "200% 0px",
            views: {
              todo: todoView,
              toggle: (node) => toggleView(node),
              pageLink: (node) => pageLinkView(node, refOptions),
              mention: (node) => mentionView(node, refOptions),
              linkCard: (node) => linkCardView(node),
            },
          }),
        ];
  return [
    ...partialMount,
    SlashCommands,
    Mentions.configure({ refs, now }),
    EditingKeymap,
    DragHandle,
    MarkdownShortcuts,
    ...(partial === false ? [BlockViews, WorkspaceRefs.configure(refOptions)] : []),
    BlockIds,
  ];
}
