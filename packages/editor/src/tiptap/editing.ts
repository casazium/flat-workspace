import type { AnyExtension } from "@tiptap/core";
import { BlockIds } from "./block-ids.ts";
import { EditingKeymap } from "./keymap.ts";
import { BlockViews } from "./nodeviews.ts";
import { MarkdownShortcuts } from "./shortcuts.ts";
import { SlashCommands } from "./slash.ts";

/** Everything the app's editor adds on top of our schema, in order: ids last, so they see every other change. */
export const editingExtensions = (): AnyExtension[] => [SlashCommands, EditingKeymap, MarkdownShortcuts, BlockViews, BlockIds];
