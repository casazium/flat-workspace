/**
 * The TipTap wrapper (decision 0005): extensions generated from our schema and the mount that validates a body before
 * loading it. A separate entry point, so packages that only store, sync or import documents never load TipTap.
 */
export { BlockIds, blockIdsKey, mayAddBlocks, newBlockId, type BlockIdsOptions } from "./block-ids.ts";
export { schemaExtensions } from "./extensions.ts";
export { editingExtensions } from "./editing.ts";
export { EditingKeymap } from "./keymap.ts";
export { BlockViews, blockViewsKey, todoView, toggleView } from "./nodeviews.ts";
export { mountEditor, type MountOptions } from "./mount.ts";
export { MarkdownShortcuts } from "./shortcuts.ts";
export { filterSlashItems, runSlashItem, setSlash, SLASH_ITEMS, SlashCommands, slashKey, slashState, type SlashItem, type SlashItemId, type SlashState } from "./slash.ts";
