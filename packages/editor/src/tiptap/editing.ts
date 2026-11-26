import type { AnyExtension } from "@tiptap/core";
import { BlockIds } from "./block-ids.ts";
import { DragHandle } from "./drag.ts";
import { EditingKeymap } from "./keymap.ts";
import { Mentions } from "./mentions.ts";
import { BlockViews } from "./nodeviews.ts";
import { RefStore } from "./refs.ts";
import { WorkspaceRefs } from "./refviews.ts";
import { MarkdownShortcuts } from "./shortcuts.ts";
import { SlashCommands } from "./slash.ts";

export type EditingOptions = { refs?: RefStore; openPage?: (pageId: string) => void; now?: () => Date };

/**
 * Everything the app's editor adds on top of our schema. The menus come first so their keys win while open; ids come
 * last, so they see every other change. `refs` supplies page titles and member names for links and mentions.
 */
export function editingExtensions({ refs = new RefStore(), openPage = () => {}, now = () => new Date() }: EditingOptions = {}): AnyExtension[] {
  return [
    SlashCommands,
    Mentions.configure({ refs, now }),
    EditingKeymap,
    DragHandle,
    MarkdownShortcuts,
    BlockViews,
    WorkspaceRefs.configure({ refs, openPage }),
    BlockIds,
  ];
}
