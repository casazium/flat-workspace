# 0068: Page history

- Status: accepted
- Date: 2026-12-12
- Evidence: `packages/db/migrations/0024_page_history.sql`; `apps/sync/src/history.ts`, `store.ts`, `server.ts`, `writer.ts`, `config.ts`; `packages/tokens/src/index.ts`; `apps/server/src/history.ts`, `imports/bodies.ts`; `packages/editor/src/diff.ts`, `tiptap/version.ts`, `tiptap/comments.ts`; `apps/web/src/workspace/HistoryPanel.tsx`; `apps/web/e2e/history.spec.ts`
- Plan: [M5](../design/m5-comments.md), PR 4 of 5 (page history)

## Context

Since M1 the page service has kept a copy of each page at most every 10 minutes of editing, for 30 days, and nothing has read them. The plan's question 6: anyone who can edit a page can see its versions and put one back; 30 days for everyone until plans set it in M7.

## Decision

- **A version is a whole copy of the body**, with the page's title then, who edited since the version before, and what it is: kept while people were editing, or the page just before a restore, a re-import or a repair. Versions from before this PR have no title or authors.
- **No edit is passed over.** An edit within 10 minutes of the last version used to be in no version at all if nobody came back to the page for a while: the next day's edits replaced it. Each page now remembers whether its stored copy is in a version, and who wrote it. One left alone for 10 minutes is kept, dated when it was stored, before newer edits replace it.
- **The page service keeps the version before a restore or a re-import, in the transaction that stores the change,** so neither happens without the other, and what it keeps is the page as it was at that moment, edits a second old included. The server's token says which it is (`keep`, only on a token for one page); a person's own token never has it.
- **A restore is an edit**, made through the page service as the person who asked, with their access checked there too. Whoever has the page open sees it at once and goes on writing. It changes only the blocks that differ, paired by their ids ([decision 0070](0070-pairing-blocks.md)). Restoring the version it kept undoes it.
- **The body first, then the title**, which is renamed under the same rules as the person's own rename. If the body is refused, nothing changes; if only the title is, the answer says so.
- **A restore tells nobody about mentions.** The text it brings back isn't newly written, so its author isn't recorded as the person who restored it.
- **Only people who can edit the page have history**, in the app and from the server. Someone who can view or comment may have been given the page after text was taken out of it. One guest isn't named to another.
- **The comparison is by block id and text** (`diffVersion`), between the version and the page as it is in the reader's editor, which it follows. Blocks are marked changed, moved, removed since or added since, each with a word as well as a color. A table is compared whole, since its rows and cells have no ids. It needs nothing from Yjs's own history, so garbage collection stays on.
- **The version is drawn by an editor bound to no document**, so images, page links and names look as they do in the page, and nothing done there can reach it.
- **A comment whose text comes back finds it again** by its quoted words, when its block says them exactly once. Text written back is new to Yjs, so a comment's old position leads nowhere. This also helps after an undo.
- **`HISTORY_DAYS`** on the page service sets how long versions are kept: 30 unless set, from 1 to 3650. A version's end is fixed when it is kept, so a change applies to new ones. Copies kept before a repair now last as long as the rest, where they had 90 days. The API server deletes expired ones daily; nothing did before.

## Consequences

- A version is kept when a page is compacted: when the last person closes it, after 5 quiet minutes, or after enough edits. A page edited moments ago has none yet.
- A rename alone makes no version. A version keeps the title its page had, so restoring one whose text is the same only renames, and nothing keeps the title it replaces.
- Text taken out of a page stays in its versions until they expire. Whoever is given edit access later, or finds a Private page moved to the workspace, can read it there; the security page says so. Deleting the page deletes them.
- Each version is a whole copy, so a page edited all day at 1 MB could add up to 144 MB. Storage isn't counted against the workspace's limit.
- Someone typing in a block at the moment of a restore may find their last words beside the restored ones, as with any two edits at once.
- A comment on words that now appear once elsewhere in its block is shown on those.
- Databases' cells and properties have no history, nor can a version be named. Both are outside M5.
- While a server is being updated, an old page service can't compact pages once the new one has changed the table. It loses nothing: edits are stored as before, and pages are compacted by the new one.
