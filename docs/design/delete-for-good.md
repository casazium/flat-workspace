# Plan: deleting pages in the trash for good

Status: **built.** Part 1 is [decision 0159](../decisions/0159-files-outlive-their-page.md), part 2 [0164](../decisions/0164-delete-for-good.md). Approved 2026-12-25 with the recommended answers (questions at the end), after two independent reviews changed it the same day ("The reviews").

## Goal

People can empty their trash and get its space back, and a picture copied to another page survives.

Done when:
- an owner or admin can delete a page in the trash for good, or empty the trash, after being told what goes;
- a file on a page that stays isn't lost with a page that goes, and stays readable there;
- the space of the other files comes back within minutes;
- deleting can't take something restored or changed since the person looked.

## Today

- **The server can already delete a page for good:** `deletePage` in `packages/access`, sent as a `DELETE` through the upload path. It takes everything under the page. Only owners and admins may, or a Private page's owner, and only from the trash. No screen offers it ([0131](../decisions/0131-comments-trash-words-titles.md)), and no version of the app ever sent one.
- **What goes with a page** goes by cascade: its text and history, comments, rows and their links, shares, read-only links, favorites, notifications, search text and files.
- **Pages are also deleted for good without the trash:** a removed member's Private pages after a time, and a deleted account's at once.
- **A picture copied to another page still belongs to the first** ([0060](../decisions/0060-attachments.md)). The copy holds the same file id, and the file's one row names one page.

  *Corrected while building part 1:* only an import makes such copies today, when several of its pages use one picture. The editor drops a picture that is cut or copied and pasted, on any page. That fault was separate, and is fixed in [0160](../decisions/0160-pasted-blocks.md).

### The copied picture breaks sooner than we thought

Reading a file asks who may open *its own* page, and nobody may open a page in the trash. So a picture copied from page A to page B stops loading on B **as soon as A goes to the trash**, not only when A is deleted for good. Restoring A mends it; deleting A would make it permanent. A reviewer saw this happen in a test.

It needs no new button to happen, so it's the first thing to fix.

## Part 1: files outlive their page

### The rule

- While a file's own page is live, that page alone decides who may open the file, as now.
- Once its own page is in the trash or gone, anyone who can open **a page that shows it** can open the file.
- A file goes when no page and no kept version has shown it for its waiting time (below).

### How

**A file's page may be empty.** `app.attachment.page_id` becomes nullable, and its foreign key sets it to null instead of deleting the row. This is in the database, so it covers every way a page can be deleted. Deleting a workspace still deletes its files, by their own reference to it.

**A small table says where a file is shown:** `app.attachment_shown (attachment_id, page_id)`, cascading from both and indexed by page too. It holds only pages other than the file's own, those in the trash included, so restoring one works at once. It isn't published to devices. It only suggests pages to check: access is still decided at each request, so losing a page loses the file at once.

**A look** fills the table for one workspace. It reads every page's stored bytes for ids, with the code of the daily check ([0151](../decisions/0151-removed-files.md)), so a page we can't decode still counts. 5,000 pages took 2 to 2.5 seconds on a laptop. The daily check does the same as it goes.

**What asks for a look is written in the database,** so a restart forgets nothing. A trigger on `app.page` marks the workspace in the same transaction, whenever a page goes to the trash or is deleted. That covers uploads, AI tools, an import taken back, removed members and deleted accounts alike. The server watches for marks every few seconds, and clears one only if it's unchanged since its look began.

- A look waits its turn if the daily check is running. It never joins one under way, which may have read the page already.
- Reading a file whose own page is gone, and which no row of the table grants, marks the workspace too, at most once a minute. So a picture copied from B to C after A went works on C in a moment, not the next day.
- Until that look is done, such a request is answered 503, not 404. The block asks again, and an offline copy on the device isn't thrown away.
- The table is written in a short transaction after the reading, under the workspace's access lock and only for pages that still exist. A reviewer made a deletion and a look deadlock without that.
- `REMOVED_FILES=off` and `BACKUP_MODE=restore-only` stop deletions only. Looks always run.

**Files only page history shows** aren't put in the table. History is for people who can edit a page, and the table would let its viewers in. For those, the app says which version it's showing, and the server checks that it shows the file and that the reader may edit its page.

### When a file of a deleted page goes

| The file | Counts toward storage | Its row goes |
| --- | --- | --- |
| Shown on another page | Yes | Never, while it's shown |
| Was shown on another page, and is then taken out | Yes | After 30 days, as any removed file |
| Never found on another page | **No, from the first look after the deletion** | **After 7 days,** if still on no page and in no version |

The first draft deleted the last kind at once. That loses a picture someone had cut and not pasted yet, or pasted on a device that is offline, or that an import still under way was about to use. With 7 days, all of those mend themselves at the next look. A device offline for longer finds its copy gone. The bytes follow a week after the row and leave backups after up to 35 days, as now.

After a backup is restored, every count starts again and these files wait the full 30 days, as `deploy/restore.md` promises devices.

### Who could gain access

**Trashing page A shows its copied pictures to everyone who can open B,** including guests and people with a read-only link to B. While A was live, those who couldn't open A saw "Image unavailable" there. This is most likely what the person who copied it meant, but trashing also reads as hiding, so it was question 1; the answer is yes.

Someone who once had a file's id and kept it on a page of their own can open the file after A goes. Ids are 24 random characters, found only in pages that show the file. The server can't tell this from an honest copy. [security.md](../security.md) will say both things.

### Everything else that reads a file's page

| Where | Change |
| --- | --- |
| Export ([0120](../decisions/0120-exporting-a-workspace.md)) | Also takes files shown on an exported page whose own page is in the trash or gone |
| An AI tool's edit of page B | Keeps any file the page already names. Today a copied picture comes back as plain text, even while A is live |
| The trigger that keeps a file in its page's workspace | Lets the page be empty. As it is, it would make deleting the page fail |
| A file's access check | One query for all the pages that show it, not three for each |
| An import | A file used on several of its pages is recorded once, with the first. A test deletes that page while the import runs |
| `admin unused-files`, `admin delete-file`, the Billing screen | Work with no page, and say 7 days where it applies |

The privacy notice's table and Help get their words in this pull request, where the rule changes.

## Part 2: deleting for good

### On the Trash screen

- Each line an owner or admin sees has **Restore** and **Delete for good**, each named with the page. Anyone sees Delete for good on their own Private pages, as the server has it, a member made a guest included.
- **It asks first,** with counts from the server:

  > **Delete “Launch plan” for good?**
  > 14 pages and 230 rows inside it go too, with their comments and history.
  > 3 pictures or files are also on other pages, and stay there. Some may be on pages you can't open.
  > Anything written offline in these pages and not sent yet is lost.
  > This can't be undone.
  >
  > Cancel · **Delete for good**

- Cancel has the keyboard. Delete stays off until the counts are there, and the counts are read out with the title.
- The line's "With 14 pages inside" counts rows as pages, and only what went at the same moment. It changes to use the dialog's words and numbers.
- **Links from other tables.** Rows deleted from a table that stays: links to them go, and results are worked out again. A whole table deleted: columns that link to it stop working. The dialog names the tables that happens to, but only those the person can open.
- Afterwards the line goes at once, "“Launch plan” was deleted for good" shows, and the keyboard moves on as after Restore. Pressing again after a lost answer counts as done.

### Emptying the trash

- **Empty trash** is for owners and admins, and takes the workspace's pages. Private pages are listed apart, with a button of their own.
- One look counts everything and lists every line. **Only those lines are deleted:** a page a colleague trashes meanwhile stays.
- The dialog gives the totals and, first, how many were put there in the last 7 days, since the list doesn't say who trashed a page and it may have been by mistake.
- Because it takes other people's pages in bulk, the person types **empty** to confirm.
- Lines go one at a time, each in its own transaction, and it says how far it got. One that changed meanwhile is skipped and named. Closing the tab stops it between two lines.

### Only what was seen, only online

Two routes in `apps/server`, not the device's upload queue:

- **Look:** what would go, and a mark: a hash of the pages and when each went to the trash.
- **Delete:** the page and that mark. If anything was restored, or trashed anew, since the look, it's refused and the dialog shows the new counts, with Delete off for a moment so a second press can't confirm them.

The queue would be wrong here: an offline deletion could arrive up to 30 days later, and take a page that had been restored, worked on and trashed again.

**The device sends what it has first.** Without that, someone could move a page out of A offline, come back online, and delete A before the move arrived; the server, not knowing, would take the page too. So the button waits until this device's queue is empty and says "Saving this device's changes first". It's off while offline, and says why.

Delete runs the existing change through the existing upload code, with its access checks, lock order and notices to open pages. The upload route then refuses a `DELETE` of a page, or of a guest's row for one.

### Faults to mend with it

- **A slow cascade.** `app.relation_edge` has no index by `from_row`, so each deleted row reads every workspace's links. Deleting a table of 20,000 rows took 34 seconds, and 10,000 took 5 to 8. With the index, 50,000 took 4.6. It holds the workspace's lock all that time, so the index comes first. One on `page.parent_id` is measured too.
- **A guest's formula status** isn't refreshed when a table goes with the page that holds it, so a rollup over it still says it works. It's refreshed when anything deleted is a table.
- **A tree shared with many guests** can be over the limit of 20,000 guest rows when deleted, though it went to the trash in parts. The refusal says to stop sharing it first.
- **The row sync service** is told how many rows went, so it tidies up as after other large changes.

### On other people's devices

- A device that holds the page drops its text, offline copy and rows at the next sync.
- **Words typed offline in it and not sent are erased without a word today,** as for a page someone lost access to. They can't be saved, as the page is gone. The device will say so: "“Launch plan” was deleted. What you'd written there offline couldn't be saved." Offering the words back is left out below.
- A link or mention of the page reads as missing. An old version open on screen says the page is gone.

### What can't delete for good

- **AI tools and Chat.** The trash stays the most an access key can do.
- **Time.** Nothing in the trash expires (question 3).
- **Support.** Backups restore a whole server, not one page, so we never promise to bring a page back.

### A record

A small table keeps who deleted which page id, when, and how many pages went, for 90 days, as agent activity is kept. It has no title, which would keep what the person wanted gone, and no screen. The server's log can't do this: it's overwritten as it fills. The privacy notice lists it.

### Said in Help

- What Delete for good does, and that it can't be undone.
- **Importing the same folder again brings a deleted page back,** as the record of it goes with the page. While it's in the trash, an import leaves it there and says so.

An import's own report lists the names of its top pages for 30 days. A page deleted for good is taken out of it.

## Tests

Every file has positive, negative and edge-case suites, and the coverage floors hold.

**Pictures**
- Copied from A to B, with A live, trashed, restored, deleted: for a member, a guest on B only, a read-only link to B, and offline.
- Copied from B to C after A is gone; B trashed while C still shows it.
- Shown on two pages, one of them Private: each person sees what they should, and nobody else does.
- Only in B's history: B's editors, and not its viewers. Only in changes not yet merged. On a page our schema can't read.
- Taken out of B by mistake after A is gone: 30 days, not 7.
- Cut from A, A deleted, pasted after a minute, and on a device that connects on day 6 and on day 8.
- A deleted with the copy inside it: both go. A removed member's and a deleted account's Private pages, with a picture copied out and one not. An import taken back whose first page held a picture a later page still shows.
- An id typed on a page by someone who never could open A, while A is live: refused.
- The server stopped after a trashing and before the look; two servers at once; the daily check running; many trashings in a second; a deletion crossing a look.
- `REMOVED_FILES=off`: pictures are mended, and nothing is deleted. A restored backup: 30 days.
- An export, and an AI tool's edit, of B after A is gone.

**Deleting**
- Each role, on a workspace page and on Private ones, their own and others'.
- Not in the trash; restored, or restored and trashed again, between look and delete; deleted twice, and by two people at once; an answer that was lost; an old app's `DELETE`.
- This device's own unsent changes: a page moved out of A offline, and a page trashed a moment before.
- A table with 50,000 rows, and many links elsewhere that stay; a deep tree; over the guest limit; links both ways, in and out of the tree; a table inside a deleted page, seen by a guest.
- Rows trashed one by one. During an import into the page, a re-import, an export, an import being taken back, a page being saved, the daily check.
- Emptying: nothing there, one, hundreds, one refused in the middle, one trashed meanwhile, the tab closed half way.
- The screen: the counts, words for one and many, the keyboard, a screen reader's names, a phone, offline.

**The whole stack, in the four browsers:** two people, a picture copied between two pages, one page trashed and then deleted for good. The other person still sees the picture, the page is gone from their device, and words they had typed offline are accounted for.

**An older database** is upgraded with its files, and nothing is deleted by it. Each rule is broken on purpose once, to see its test fail.

**Speed,** measured and written down: a look, a 50,000-row table deleted, and how long the workspace's other changes wait.

## Order

| PR | What | Why by itself |
| --- | --- | --- |
| 1 | Part 1: files outlive their page. A migration and a decision record | Mends a fault people can hit today, and must be right before deletions are common |
| 2 | Part 2: the indexes and the record's migration, the routes, the dialogs, Empty trash, Help, security.md, the onboarding guide and a decision record | Builds on 1 |

By hand on staging after each: copy a picture from one page to another, trash the first, then delete it.

## Left out

- **A copy that owns its file.** Pasting a picture on another page could ask the server for a file of its own, with the same bytes, which costs no storage. Then people who can open only page B would see it while A is live, which they can't now. Built since, in [0160](../decisions/0160-pasted-blocks.md). It can't replace part 1: copies already made, and those pasted offline, would still break.
- **Offering back words written offline** in a page that is gone. It would also change what happens when someone loses access, where the device must keep nothing of the page.
- **Remembering deleted pages for later imports.**
- **Choosing several pages** to delete at once, and deleting one version from a page's history.
- **Storage for text and rows,** which isn't counted.

## The reviews

Two reviewers read the first draft against the code on 2026-12-25 and tried parts of it on a test database: one looked at files and who can open them, the other at deleting. What changed:

- files are no longer deleted at once, and the space comes back separately from the file going;
- what still needs a look is kept in the database, and new copies made later are found within a moment;
- who gains access was wrong in the draft, and is now a question;
- history's pictures stay for editors, and AI edits keep copied pictures;
- a device sends its own changes before it deletes;
- the draft claimed unsent words were listed for their writer; they're erased;
- the missing index, the guest's formula status, and what happens to linked columns;
- Empty trash deletes only what was counted, and asks for more than a click;
- a lasting record in place of the server's log.

## Questions

Answered 2026-12-25: the product owner took every recommendation.

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | When page A goes to the trash, may everyone who can open page B see the pictures copied there? | **Yes.** Someone put them on B to be seen. The other choice is a broken picture for the whole team, as now |
| 2 | Who may delete for good? | **Owners and admins, and each person their own Private pages,** as the server has it now. A member can put anything they can edit in the trash, so letting them delete too would let one person destroy the team's work |
| 3 | Should the trash empty itself after a time? | **Not now.** The button solves the storage problem. A timer would delete things nobody looked at, starting with everything already in the trash |
| 4 | How hard should it be? | **One dialog for a page; typing “empty” for the whole trash.** A page is already two steps from being live, while emptying takes many people's pages at once |
| 5 | Should owners see who deleted what? | **Not on a screen at first.** The record is there for 90 days if a team asks us |
