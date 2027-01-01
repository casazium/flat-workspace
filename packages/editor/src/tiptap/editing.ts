import type { AnyExtension } from "@tiptap/core";
import { Attachments, fileView, imageView, NO_SOURCE, type AttachmentSource } from "./attachments.ts";
import { BlockIds } from "./block-ids.ts";
import { DragHandle } from "./drag.ts";
import { Writing } from "./format.ts";
import { EditingKeymap } from "./keymap.ts";
import { LinkPreviews, type LinkTitle } from "./link-previews.ts";
import { Mentions, type MentionItem } from "./mentions.ts";
import { BlockViews, todoView, toggleView } from "./nodeviews.ts";
import { DEFAULT_BUDGET, PartialMount } from "./partial.ts";
import { RefStore } from "./refs.ts";
import { linkCardView, mentionView, pageLinkView, WorkspaceRefs } from "./refviews.ts";
import { MarkdownShortcuts } from "./shortcuts.ts";
import { SlashCommands } from "./slash.ts";
import { Tables } from "./tables.ts";

/**
 * `partial`: render long pages partially (step 9; docs/design/partial-mounting.md). Off by default here; `apps/web` turns
 * it on with `{}`. Pass a budget to change how many blocks render in full at mount.
 */
/** `attachments`: where uploaded images and files are read from and, where the reader may edit, how files are uploaded. */
export type EditingOptions = {
  refs?: RefStore;
  openPage?: (pageId: string) => void;
  now?: () => Date;
  partial?: false | { budget?: number; margin?: string };
  attachments?: AttachmentSource;
  /** Called with each mention picked from the "@" list. */
  onMention?: (item: MentionItem) => void;
  /** Reads a link card's title (M1b PR 3): null where the reader can't ask, as on a read-only link. */
  linkTitle?: LinkTitle | null;
  /** Whether the slash menu lists Ask AI (M6 PR 1): asked as the menu opens, since AI can be switched on and off. */
  ai?: () => boolean;
};

/**
 * Everything the app's editor adds on top of our schema. The menus come first so their keys win while open; ids come
 * last, so they see every other change. `refs` supplies page titles and member names for links and mentions.
 */
export function editingExtensions({ refs = new RefStore(), openPage = () => {}, now = () => new Date(), partial = false, attachments = NO_SOURCE, onMention = () => {}, linkTitle = null, ai = () => false }: EditingOptions = {}): AnyExtension[] {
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
              image: (node) => imageView(node, attachments),
              file: (node) => fileView(node, attachments),
            },
          }),
        ];
  return [
    ...partialMount,
    SlashCommands.configure({ uploads: attachments.upload !== undefined, ai }),
    Tables,
    Attachments.configure({ source: attachments, views: partial === false }),
    LinkPreviews.configure({ title: linkTitle }),
    Mentions.configure({ refs, now, onInsert: onMention }),
    EditingKeymap,
    DragHandle,
    Writing,
    MarkdownShortcuts,
    ...(partial === false ? [BlockViews, WorkspaceRefs.configure(refOptions)] : []),
    BlockIds,
  ];
}
