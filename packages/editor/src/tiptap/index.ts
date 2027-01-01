/**
 * The TipTap wrapper (decision 0005): extensions generated from our schema and the mount that validates a body before
 * loading it. A separate entry point, so packages that only store, sync or import documents never load TipTap.
 */
export { BlockIds, blockIdsKey, mayAddBlocks, newBlockId, type BlockIdsOptions } from "./block-ids.ts";
export { schemaExtensions } from "./extensions.ts";
export { acceptAnswer, ASSIST_CONTEXT, assistRange, findHeld, holdRange, NOTES, paragraphsOf, PLACEMENT, rangeAbove, separateUndo, type AcceptNote, type AssistPlacement, type AssistRange, type HeldRange } from "./assist.ts";
export { anchorFromSelection, Comments, commentsKey, commentsState, findBlock, MAX_QUOTE, placeThreads, setActiveThread, setThreads, threadAt, type CommentsOptions, type NewAnchor, type Placement, type ThreadAnchor } from "./comments.ts";
export { Attachments, attachmentsKey, blockFor, fileView, formatSize, imageView, insertFiles, MALWARE_FILE_TEXT, MALWARE_IMAGE_TEXT, NO_SOURCE, CopiesBusy, NotCopied, uploadFromSlash, type AttachmentSource, type StoredFile } from "./attachments.ts";
export { editingExtensions, type EditingOptions } from "./editing.ts";
export { canFormat, emptyHintKey, FORMATS, hasMark, isEmptyPage, linkOf, openLink, removeLink, setLink, toggleFormat, Writing, type FormatMark } from "./format.ts";
export { DragHandle, moveBlock, startDrag, topBlockAt } from "./drag.ts";
export { EditingKeymap } from "./keymap.ts";
export { acceptLinkOffer, ASK_EVENT, askForTitle, dismissLinkOffer, linkOffer, LinkPreviews, linkPreviewsKey, type AskDetail, type LinkOffer, type LinkTitle } from "./link-previews.ts";
export { BlockViews, blockViewsKey, todoView, toggleView } from "./nodeviews.ts";
export { CHANGE_LABELS, mountVersion, type VersionViewOptions } from "./version.ts";
export { mountEditor, type MountOptions } from "./mount.ts";
export { insertMention, Mentions, mentionState, setMention, suggestMentions, type MentionItem, type MentionState } from "./mentions.ts";
export { dateLabel, localDate, pageLabel, RefStore, type MemberRef, type PageRef } from "./refs.ts";
export { linkCardView, mentionView, pageLinkView, WorkspaceRefs } from "./refviews.ts";
export { DEFAULT_BUDGET, dormantCount, initialState, PartialMount, partialKey, wakeBlocks, type PartialOptions } from "./partial.ts";
export { MarkdownShortcuts } from "./shortcuts.ts";
export { AI_ITEM, filterSlashItems, runSlashItem, setSlash, SLASH_ITEMS, takeSlashQuery, SlashCommands, slashKey, slashState, UPLOAD_ITEM, type SlashItem, type SlashItemId, type SlashState } from "./slash.ts";
export { growTable, runTableAction, tableActions, tableAtCursor, tableChange, type TableAction, type TableActionId, type TableLine } from "./table-actions.ts";
