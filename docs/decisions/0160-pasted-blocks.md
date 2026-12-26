# 0160: Pasted blocks come back whole, and a pasted file belongs to the page it's pasted on

- Status: accepted
- Date: 2026-12-26
- Evidence: `packages/editor/src/schema.ts`, `packages/editor/src/tiptap/attachments.ts`, `paste.test.ts` beside it, `apps/server/src/attachments/copies.test.ts`, `apps/web/src/attachments/pasted.ts`, `apps/web/e2e/paste.spec.ts`

## Context

An editor puts what is cut or copied on the clipboard as HTML, and reads it back by the schema's parse rules. Five of our nodes were written as HTML with no rule to read them: images, files, page links, link cards and mentions. Cutting one and pasting it lost it, on the same page too.

Reading images and files back isn't enough. A file belongs to one page, whose readers may open it ([0060](0060-attachments.md)). Pasted on another page as it is, a picture would be missing for anyone who can't open the first.

The editor library also took any HTML attribute named as one of ours, over what our own rule said. A web page's `<td align="justify">`, `<blockquote id="12">` or `<ol start="0">` became a value the page service refuses, so the page stopped saving.

## Decision

**All five nodes are read back,** with every attribute they had. A rule takes nothing that `parseDoc` would refuse: such a block is left out, and the words around it stay. Another site's `<figure>` or `<img>` is still not taken.

**Only our own rules read pasted HTML.** The editor library's reading by attribute name is turned off for every node and mark.

**A pasted file gets a copy that belongs to the page.** After a paste, or a drop from another window, the editor asks the server for this page's copy of each file (`POST /api/attachments/:id/copies`). It then points every block on the page that names the file at the copy. This isn't a step to undo.

- **It needs what doing it by hand would:** read access to the file and edit access to the page.
- **In the same workspace** the copy is a row naming the same stored bytes, so it uses no more storage.
- **From another workspace** the bytes are stored again and checked for malware, and they count there, as if the person had downloaded and uploaded the file. Workspaces never share files.
- **A page has one copy of a file under one name,** however often or by however many people it's pasted. A page's own file is given back as it is.

**Until the copy is there, the block names the first page's file,** so the person who pasted it sees it at once. While the server can't be reached, the editor asks again after 3, 15 and 60 seconds, then when the browser is back online or its tab is looked at. When the server is already checking as many files for the person as it does at once, the rest wait their turn.

**The device remembers what isn't finished,** by page, and finishes it when the page is next opened there. Someone may paste and leave at once, or close a page they pasted on offline. Only ids are kept. Signing out forgets them, and so does someone else signing in; a session that ends by itself keeps them, as it keeps page text not yet sent.

## Alternatives considered

- **Let whoever can open a page open every file it names.** Then writing a file's id on a page would open the file to that page's readers, whoever wrote it. While a file's page is there, that page alone decides ([0159](0159-files-outlive-their-page.md)).
- **Have the server copy files as it saves a page.** It would work for every device. But the page service would have to change people's pages by itself, and judge whose access counts for each picture.
- **Ask about every file whenever a page is opened.** It would mend pictures that imports share, too. But opening a page would then change it.

## Consequences

- Pasting a mention on another page tells that person, as writing it there does. Moving one within a page doesn't.
- If the person who pasted offline never opens the page on that device again, the picture stays the first page's, and readers who can't open that page don't see it. Once the first page is gone, 0159 applies.
- When there's no room for a copy, the page says so and the block stays as it is.
- A copy whose block was undone before the page used it is a file on no page, deleted after 30 days ([0151](0151-removed-files.md)).
- Pasting a table with merged cells can still give rows of different widths, which the page service refuses. That's older than this change and separate from it.
