# 0159: A file outlives the page it was added to

- Status: accepted
- Date: 2026-12-25
- Plan: [delete-for-good.md](../design/delete-for-good.md), part 1
- Evidence: `packages/db/migrations/0055_files_outlive_pages.sql`, `apps/server/src/attachments/shown.ts` and `shown.test.ts`, `packages/db/src/files-outlive-pages.test.ts`, `apps/web/e2e/removed-files.spec.ts`

## Context

A file belongs to one page ([0060](0060-attachments.md)), and that page decided who could open it. An import that uses one picture on several pages stores it once, with the first of them. When that page went to the trash, the picture stopped loading on all the others. Deleting the page for good deleted the file too, so restoring nothing could bring it back.

## Decision

**While a file's own page is there, that page alone decides who may open it.** Once it's in the trash or gone, whoever can open a page that shows the file can open the file.

**A deleted page leaves its files.** `app.attachment.page_id` becomes null instead of taking the row with it, whatever deleted the page.

**A table says where each file is shown:** `app.attachment_shown`, without the file's own page. It only suggests pages to ask about. Access is decided at each request, and a page saved since the last look is read again, so a file taken off a page closes to that page's readers at once.

**The server looks for files when the database asks.** A look reads every page's stored bytes, as the daily check does ([0151](0151-removed-files.md)), which fills the table too. Triggers ask for one in the transaction that puts a page in the trash or deletes it. So nothing that does either has to remember to, and a restart loses nothing. The server checks every 2 seconds, and leaves 10 between two looks at one workspace. With several servers, one takes each look.

**Until the look is done, the answer is 503, not 404.** The block asks again by itself, and a device keeps its offline copy. If a page was saved since the last look, someone opening a file that wasn't found asks for another, at most once a minute for a workspace. People who aren't in the workspace, or whose link no longer works, always get 404. So someone who already has a file's id can tell from a 503 that something in the workspace was saved, but not what or by whom.

**A version in page history shows its files to those who can see the version.** The app says which version it's showing, and the server checks that it holds the file, that the plan still keeps it, and that the reader may edit its page.

**How long a file is kept once its page is deleted:**

| The file | Counts toward storage | Deleted |
| --- | --- | --- |
| On another page | Yes | Not while it's there |
| Was on another page, or in a version the daily check found, and no longer is | Yes | After 30 days, as any removed file |
| Never found on another page | No, from the first look | After 7 days, unless a version still shows it |

The bytes go a week later, as before. After a backup is restored, every file already without a page waits the 30 days. With `REMOVED_FILES=off` nothing is deleted: files of deleted pages stay on the disk, uncounted, until it is on again.

**An AI edit keeps the files a page already shows,** whichever page they were added to. Before, it turned them into plain text, even while their own page was there.

**An export holds a file its pages show** once the file's own page is in the trash or gone. A look runs first if there are any such files.

## Who gains access

- **Putting page A in the trash shows its files on page B to everyone who can open B,** guests and people with a read-only link included. Before, those who couldn't open A saw "Image unavailable" there. The product owner chose this on 2026-12-25.
- **Someone who kept a file's id or address** and put it on a page of their own in the same workspace can open the file once its own page is in the trash or gone, and so can that page's readers. An id is 24 random characters, found in pages and versions that show the file and in its address. The server can't tell this from an honest use.

## Not chosen

- **Looking when someone asks for the file.** It takes about 2 seconds on 5,000 pages, for each file, and anyone could ask.
- **Writing down each page's files as it is saved.** It would slow every save, and anything it missed would be a file deleted by mistake.
- **Deleting such files at once.** An import under way may be about to use one, and a device that is offline may hold a page that does.
- **Giving each page its own copy of the record.** Better in the long run, since the other page's readers would see the picture while the first page is there. It can't replace this: files shared already exist, and devices can be offline.

## Consequences

- **Pasting doesn't make a second use yet.** The editor drops an image or file block that is cut or copied and then pasted, on the same page too: the schema writes these blocks as HTML but has no rule to read them back. The plan took for granted that pasting worked. The browser test for this change found that it doesn't. It is a fault of its own, left out of this change.
- A look reads a whole workspace. One runs a few seconds after pages with files go to the trash, however many go at once.
- A file no reader can find is looked for again only after something is saved.

## Measured

On a laptop, a made-up workspace of 5,000 pages (45 MB) and 2,000 files: a look took 2.1 s, finding whether a reader may open a file on 100 pages under 2 ms, and deleting a page that owned 2,000 files 0.04 s, and one with 32,000 0.7 s. Asking for a look at every file, as the first version did, took 54 s for 32,000: the review found it. Putting 5,000 pages in the trash took about 50 ms with and without the new trigger.
