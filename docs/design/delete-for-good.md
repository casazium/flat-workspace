# Plan: deleting pages in the trash for good

Status: **proposed, 2026-12-25.** The questions at the end are for the product owner. Nothing is built.

## Goal

People can empty their trash and get its space back, and a picture copied to another page survives.

Done when:
- an owner or admin can delete a page in the trash for good, or empty the trash, after being told what goes;
- a file shown on a page that stays is never lost with a page that goes, and stays readable there;
- the space of the other files comes back the same day, usually within minutes;
- deleting can't take something restored or changed since the person looked.

## Today

- **The server can already delete a page for good:** `deletePage` in `packages/access`, sent as a `DELETE` through the upload path. It takes everything under the page. Only owners and admins may, or a Private page's owner, and only from the trash. No screen offers it ([0131](../decisions/0131-comments-trash-words-titles.md)).
- **What goes with a page** goes by cascade: its text and history, comments, rows and their links, shares, read-only links, favorites, notifications, search text and files.
- **Pages are also deleted for good without the trash:** a removed member's Private pages after a time, and a deleted account's at once.
- **A picture copied to another page still belongs to the first** ([0060](../decisions/0060-attachments.md)). The copy holds the same file id, and the file's one row names one page.

### The copied picture is broken sooner than we thought

Reading a file asks who may open *its own* page, and nobody may open a page in the trash. So a picture copied from page A to page B stops loading on B **as soon as A goes to the trash**, not only when A is deleted for good. Restoring A mends it; deleting A would make it permanent.

This happens today, with no new button, so it's the first thing to fix.

## Part 1: files outlive their page

### The rule

- While a file's own page is live, that page alone decides who may open the file, as now.
- Once its own page is in the trash or gone, anyone who can open **a page that shows it** can open the file.
- A file goes when no page and no kept version shows it.

### How

**A file's page may be empty.** `app.attachment.page_id` becomes nullable, and its foreign key sets it to null instead of deleting the row. This is in the database, so it covers every way a page can be deleted. Deleting a workspace still deletes its files, by their own reference to it.

**A small table says where a file is shown:** `app.attachment_shown (attachment_id, page_id)`, both cascading. It holds only pages other than the file's own. It isn't published to devices.

- It's filled by reading pages' stored bytes for ids, with the code the daily check uses ([0151](../decisions/0151-removed-files.md)), so a page we can't decode still counts.
- The daily check writes it for the whole workspace, as it already reads every page.
- A **quick pass** does the same for one workspace as soon as a page with files goes to the trash or is deleted. Reading 5,000 pages took 2 to 2.5 seconds on a laptop. A block that can't load asks again three times in about a minute, so most readers see a picture come back by itself.
- A stopped server loses nothing: a file with no page and no pass since is looked for at the next hourly round.

**Reading** looks at the file's own page first, then, if that is in the trash or gone, at the pages in the table, with the same access checks. Read-only links follow the same rule. The address stays the same, so offline copies keep working.

**When the pass finds a file of a deleted page on no page,** it goes at once, without the 30 days, if no kept version shows it either. The 30 days are for a block taken out by mistake; here someone chose to delete the page. It uses the same last look under the uploads' lock as the daily check, and `REMOVED_FILES=off` and `BACKUP_MODE=restore-only` stop it too. The bytes follow a week later and leave backups after up to 35 days, as now.

If only a version shows it, that version's page goes in the table, so its history still shows the picture. It goes when the version does.

### Who could gain access

Someone who could once open page A, and kept a file's id on a page of their own, can open that file again after A is trashed or deleted. The id is 24 random characters, shown only to people who can open a page with the file, so they already had it and could have saved it. The server can't tell this from an honest copy. We accept it, and say so in [security.md](../security.md).

Restoring A returns the decision to A. So does nothing else: a person who loses B loses the file through B at once.

### Everything else that reads a file's page

| Where | Change |
| --- | --- |
| Export ([0120](../decisions/0120-exporting-a-workspace.md)) | Also takes files shown on an exported page whose own page is in the trash or gone |
| What AI tools are told of a page's files | The same |
| The trigger that keeps a file in its page's workspace | Lets the page be empty; the new table gets the same check |
| Importing again, taking an import back | Tested, no change expected |
| `admin unused-files`, `admin delete-file` | Work with no page |

## Part 2: deleting for good

### On the Trash screen

- Each line an owner or admin sees has **Restore** and **Delete for good**. Members see Delete for good only on their own Private pages; guests never.
- **Empty trash** at the top, for owners and admins, takes the workspace's pages. Private pages are listed apart, with a button of their own, so nobody empties both by one press.
- **It asks first,** in a dialog that says what goes, counted by the server:

  > **Delete “Launch plan” for good?**
  > 14 pages and a table with 230 rows go with it, with their comments and history. 3 pages were put in the trash before it, and go too.
  > Pictures and files also shown on other pages stay there.
  > This can't be undone.
  >
  > Cancel · **Delete for good**

- Cancel has the keyboard. For a page with nothing inside, the dialog is one line shorter; nothing has to be typed.
- **Other tables that link to its rows** lose those links; when there are any, the dialog says "Links to it in 2 other tables will be emptied". It names no table, since one could be in someone's Private section.
- Afterwards: "“Launch plan” was deleted for good", and the keyboard moves on as after Restore.
- **Members are told** at the top of the screen that owners and admins can delete pages for good.

### Only what was seen, only online

Two routes in `apps/server`, not the device's upload queue:

- **Look:** what would go: counts, and a mark made from the pages in the trash and when each went.
- **Delete:** names the page and that mark. If anything was restored, or trashed anew, since the look, it's refused and the dialog looks again.

The queue would be wrong here. An offline deletion could arrive up to 30 days later and take a page that had been restored, worked on and trashed again. The button is off while offline, and says why.

Delete then runs the existing change through the existing upload code, with its access checks, lock and notices to open pages. **The upload path stops accepting a page's `DELETE`:** no version of the app sends one, and it checks no mark. The tests that use it move to the route.

**Emptying** deletes one line at a time, each in its own transaction, and says how far it got. A line that changed meanwhile is skipped and named. Closing the tab stops it between two lines, and what's left stays in the trash.

### On other people's devices

Nothing new is needed, but each needs a test with the parts together:

- a device that holds the page drops its text, offline copy and rows at the next sync;
- words typed offline into a deleted page are listed under "Couldn't save", as for a page someone lost;
- a link or mention of the page reads as missing, and a relation, rollup or formula over its rows recalculates;
- someone with the page's history or an old version open is told the page is gone.

### What can't delete for good

- **AI tools and Chat.** The trash stays the most a token can do.
- **Time.** Nothing in the trash expires (question 2).
- **Support.** Backups restore a whole server, not one page, so we never promise to bring a page back.

### A record

The server's log says who deleted which page id, when, and how many pages went: never a title, which would keep what the person wanted gone. Question 4 is whether owners should see this.

## Tests

Every file has positive, negative and edge-case suites, and the coverage floors hold.

**Pictures**
- Copied from A to B: A live, trashed, restored, deleted; for a member, a guest on B only, a read-only link to B, and offline.
- Shown on two pages, one of them Private: its owner and the others each see what they should, and nobody else.
- Only in B's history; only in changes not yet merged; on a page our schema can't read.
- B deleted as well: the file goes. B only trashed: it stays.
- A deleted with the copy inside it: the file goes with both.
- A copy saved between the pass's reading and its deletion.
- A removed member's and a deleted account's Private pages, with a picture copied out and one not.
- An id typed on a page by someone who never could open A, while A is live: refused.
- The server stopped after the deletion and before the pass; two servers at once.
- An export, and an AI tool, of B after A is gone.

**Deleting**
- Each role, on a workspace page and on Private ones, their own and others'.
- Not in the trash; restored, or restored and trashed again, between look and delete; a page put inside; deleted twice; by two people at once; an old app's `DELETE`.
- A table with 50,000 rows; a tree 1,000 deep; over the limit on guest rows; relations both ways, in and out of the tree.
- During an import into the page, a re-import of it, an export, an import being taken back, a page being saved, the daily check.
- Emptying: nothing there, one, hundreds, one refused in the middle, the tab closed half way.
- The screen: the counts, the words for one and many, the keyboard, a phone, offline.

**The whole stack, in the four browsers:** two people, a picture copied between two pages, one page trashed and then deleted for good; the other person still sees the picture, and the page is gone from their device.

**An older database** is upgraded with its files, and nothing is deleted by it. Each rule is broken on purpose once, to see its test fail.

**Speed,** measured and written down: the quick pass, a 50,000-row table deleted, and how long the workspace's other changes wait.

## Order

| PR | What | Why by itself |
| --- | --- | --- |
| 1 | Part 1: files outlive their page. A migration, a decision record | Mends a fault people can hit today, and must be right before deletions are common |
| 2 | Part 2: the routes, the dialog, Empty trash, words in Help, security.md, the privacy notice's table and the onboarding guide | Nothing to migrate |

By hand on staging after each: copy a picture from one page to another, trash the first, then delete it.

## Left out

- **A copy that owns its file.** Pasting a picture on another page could ask the server for a file of its own, with the same bytes, which costs no storage. Then people who can open only page B would see it while A is live, which they can't now. It's worth doing next. It can't replace part 1: copies already made, and those pasted offline, would still break.
- **Choosing several pages** to delete at once.
- **Deleting one version** from a page's history.
- **Storage for text and rows,** which isn't counted.

## Questions

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | Who may delete for good? | **Owners and admins, and each person their own Private pages,** as the server has it now. A member can put anything they can edit in the trash, so letting them delete too would let one person destroy the team's work |
| 2 | Should the trash empty itself after a time? | **Not now.** The button solves the storage problem. A timer would delete things nobody looked at, starting with everything already in the trash. Look again if trashes grow |
| 3 | Is one dialog enough, or should people type the page's name? | **One dialog, with the counts.** It's already two steps from a live page, and typing is what we ask for a whole workspace |
| 4 | Should owners see who deleted what? | **Not at first.** The server's log has it if a team asks us. A list on screen would need names of pages meant to be gone |
