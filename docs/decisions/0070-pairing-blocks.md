# 0070: A restore or a re-import pairs blocks before it changes them

- Status: accepted
- Date: 2026-12-12
- Evidence: `packages/editor/src/replace.ts` and its tests; `apps/server/src/imports/bodies.ts`; `apps/server/src/history.test.ts`, `imports/reimports.test.ts`
- Changes: [0063](0063-reimports.md) (how a body is replaced), [0068](0068-page-history.md) ("changes only the blocks that differ")

## Context

A restore (M5 PR 4) and a re-import (M4 PR 4) make a page's live body read as another document, with y-prosemirror's `updateYFragment`. That leaves equal blocks alone at the start and the end of a page, and pairs the ones between by position. An independent review of M5 found what that does when a block was added or removed above another change:

- each element in between became the block before it, and the last was deleted;
- words typed in the deleted one by someone offline, or not yet sent, were lost. Their editor said "saved", and neither the page nor any version had them;
- words typed in the others landed in another block;
- someone who had moved a block while offline could have all their offline work refused, for a duplicate block id.

## Decision

- **`replaceBody` pairs the blocks itself, at every level,** and leaves y-prosemirror only what is inside a pair: a block's attributes and text. A block that is paired stays the same Yjs element, so what someone writes in it meanwhile is merged into it.
- **A restore pairs by block id.** Blocks with different ids are never paired. A table's rows and cells have no id, so they are paired by the ids of the blocks in them.
- **A re-import pairs by what blocks say.** An imported block's id is made from its position in the file, so a paragraph added at the top gives every id below it to another block. A restore does the same on a page whose history has a re-import, since versions on either side of one give the same id to different blocks.
- **What blocks say is compared in this order:**
  1. blocks that say something nothing else on the page does;
  2. between those, the longest run of equal ones, so a divider or a heading that comes again and again goes with the blocks around it;
  3. between those, blocks whose text begins and ends alike, for at least half of the longer one: the same paragraph, edited;
  4. what is left, by position.
- **Where blocks changed places,** as many as can keep their order keep their element, and the rest are written again. Yjs can't move an element.
- **Time and memory have limits,** since a member can import any page and this runs in the API's process: 1,000,000 comparisons for equality in a stretch of blocks, 20,000,000 letters for likeness in a page, and 20 rounds of step 1, each of which can show more blocks said once. Past a limit, equal blocks are paired as they come and the rest by position. Nine cases of 5,000 blocks, two of them made to be slow, take 0.02 to 0.3 s each, at most six times as long as building the two pages.

## Consequences

- Words written offline in a block the restore takes out, moves past others or turns into another type are still lost from the page, as when someone deletes that block while another person types in it.
- A block moved by a restore and, offline, by someone else is in the page twice with one id, as is one a restore brought back and its deleter then brings back with undo. The page service refuses that person's changes, and their editor offers them their text, as before.
- A comment on a whole block of an imported page stays with the block's id, so after a paragraph is added above it in the file, it is shown on the block that has that id now. A comment on words follows its words.
- `packages/editor` has no new dependency. `apps/server`'s tests use `yjs`, which the repo already has.

## Also fixed from the same reviews

- **Deleting a comment deletes only that comment.** A device that knew of no replies deleted the whole thread, which for an owner or admin took a reply it hadn't heard of yet. The server still deletes a thread left empty.
- **A notification that becomes unread again stays unread** in a tab left open at its thread.
- **A comment the server refuses is shown in "Couldn't save",** with its text to copy, also when it was refused for its length.
- **A NUL character in a page's text** no longer stops everyone on that page from being told they were mentioned.
- **A compaction waits for a restore's version to be kept,** so a crash between them can't leave the page before the restore nowhere.
- **A refused change leaves guests' rows alone.** When one change in an upload was refused after the server had read a page's guest rows, the next accepted change deleted them, and the page left those guests' sidebars.
