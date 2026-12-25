# Plan: cleaning up removed files

Status: **approved 2026-12-24 with the recommended answers** (questions at the end), after independent reviews changed it the same day ("The reviews"). Built the same day; [decision 0151](../decisions/0151-removed-files.md) says where the build differs.

## Goal

A file taken out of a page is deleted in time, and stops counting toward the workspace's storage. Today neither happens while its page exists ([tasks](../tasks.md), "From those reviews, still to do").

**This job never deletes a file someone can still see.** A deletion can't be undone from the app, so wherever the server can't be sure, the file stays.

Done when:
- a file no page or kept version shows is deleted, and its space is given back;
- the job leaves alone every file a page or kept version in its workspace shows, and tests try hard to break that;
- people can read how long removed files are kept.

## Today

- **A file belongs to the page it was uploaded to** (`app.attachment`, [0060](../decisions/0060-attachments.md)). Its row goes only when that page is deleted for good. Taking the block out of the page changes nothing: the file still counts, and anyone who can read the page can still open its address.
- **Storage counts each distinct file once** (`app.workspace_attachment_bytes`).
- **The daily sweep** deletes a file's bytes 7 days after the last row naming it went ([0093](../decisions/0093-backups.md)). That part works, and stays.
- **Pages in the trash never go.** The server accepts deleting one for good, from owners and admins, but the app has no button for it ([0131](../decisions/0131-comments-trash-words-titles.md)) and nothing expires. Only Private pages of removed members and deleted accounts are deleted. So for most workspaces storage only goes up, whatever people remove. This plan mends half of that; the trash is question 5.

## What counts as in use

| Where the file is named | In use? |
| --- | --- |
| Any page's body in the same workspace, Private pages and the trash included | Yes. A picture copied to another page still points at the first page's file |
| A version in page history, while it's kept | Yes: history promises the page as it was |
| A stored copy of a page that history hasn't taken yet | Yes: the next edit may make it a version |
| Changes on a device that hasn't connected yet | The server can't know. The 30 days are for this |
| A page in another workspace | No. The file belongs to the first workspace |
| A file's address typed in a comment | No. Comments hold no files |

## The rule

A file's row is deleted once **both** are true:

1. the daily check has found it on no page for **30 days**;
2. **no kept version** shows it.

Its bytes go 7 days later, as now, so a database restored from up to a week back still finds them. Backups keep them up to 35 days more, as the privacy notice says.

| Plan | History | A removed file is usually gone after |
| --- | --- | --- |
| Free | 7 days | 30 days |
| Starter | 30 days | 30 days or a little more |
| Team, Business | A year | **About a year.** A file that was on a page for more than a few minutes is usually in a version |
| Any, after moving to a plan with less history | The longer history, for 90 days more | Up to 90 days after the change, or 30 days, whichever is later |

- **Why 30 days at least:** undo, a removal noticed late, and work written offline.
- **Back on a page when a daily check looks:** it's in use, and the count starts again from nothing. A file put back and removed again between two checks isn't noticed, and keeps its count. If more than 2 days pass without a check, every count in the workspace starts again.
- **After that,** an undo or a device that was away for longer can bring back a block whose file is gone. The block says so ("What people see").
- **Files found to hold malware** follow the same rule, no sooner: a later check can find that one was clean after all.

## How the server knows

### Reading names from stored bytes

A page is stored as a Yjs document, in binary. A file's id (`a_` and 24 random characters) is in those bytes as plain text, so the server can look for the ids it knows without understanding the page.

This errs the right way. A page our code can't read, a block type added later, or an id inside a link still counts as a use. Decoding pages into our schema, as search does, would miss a file on any page that fails to decode.

Checked while writing this plan, on 3,000 generated documents: every id was found, in both the stored copy and the separate updates, and an id was gone from the stored copy once its block was removed. A reviewer tried it separately on a few cases.

- **Updates not yet merged** still hold a removed file's id, and a page nobody opens again may never merge them. When such a page names a file, its updates are applied to a scratch document and its bytes are searched instead. If that fails, the raw bytes decide.
- **A stored copy not yet in history** (`unkept_authors` is set) is always searched as it is, too.
- **Known ids are searched for,** rather than anything that looks like one: the byte after an id can look like part of it. The search finds each `a_` and looks up what follows, at each length the workspace's ids have.

### Nothing remembered between days

Each day the job reads the pages of every workspace that has files, again. It would be quicker to remember what each page named and read only what changed, and the first draft did. A reviewer found how that loses a file: an import writes a page before its files are recorded, so a server stopped in between would remember "names nothing" for a page that shows them.

Searching is quick when done in one pass: a reviewer measured about 18 ms for 2,000 ids in 200 MB, against over a minute looking for each id in turn. So the cost is reading the pages from the database, which the build measures. The job pauses between pages, so the server goes on answering. If it's too slow for a large workspace, remembering may only choose which pages to read first; every file about to be deleted is still looked for on all of them.

### Two columns and a small table

None is published, so no device receives them. On `app.attachment`:

- `unused_days`: on how many daily checks in a row no page named it; 0 when one does. **Days are counted, not worked out from a date.** A server that was off, or a database restored from a backup, then can't make a file look older than what was really seen.
- `kept_by_version`: a version that shows it, and that version's `taken_at`. While both still match there is no need to read history again; an agent's version can be brought up to date in place, which changes its `taken_at`.

And `app.file_check`: when each workspace was last counted. It is written in the same transaction as the counts, so a run that stops half way has either counted a workspace or not, and several deploys in a day still count one day.

### The daily job

It runs in `apps/server` after old versions are pruned, whether or not the steps before it failed, and the sweep runs after it. Today those two run side by side, so `bin.ts` changes. An advisory lock keeps it to one server at a time. It counts a workspace at most once in 20 hours, going by `app.file_check`, and doesn't run in the first hour after a start.

A workspace at a time:

1. Read every page's stored copy and updates, a few at a time, each page in one statement. Remember what was read: the copy's `compacted_at` and the updates' numbers.
2. Set `unused_days` to 0 on files a page names, and add 1 on the others. If the last count is over 2 days old, set them all to 0 instead.
3. For files at 30 or more, with no version already known to keep them, read the workspace's versions, newest first.
4. For what's left, take the lock uploads use and ask the database, in one query, whether any page or version that is new or differs from what was read names one of them. Delete the rest at once.

- **All the slow reading is outside the lock,** so uploads and imports don't wait for it.
- **"Differs" is never judged by time.** A save's time is when it began, and a version can be dated back, so one that landed after the reading can look older than it.
- **It gives way to other work.** Only rows whose count changes are written, in id order, and a row something else holds, such as an account being deleted, is left for the next day.
- **If anything can't be read** because the database failed, nothing is counted or deleted in that workspace that day, and the log says so.
- **What's left of the race:** a file unused for 30 days, brought back in the seconds before its deletion by a change not yet stored. Its block would say the file isn't available. Preventing it would mean a lock on every save, which isn't worth it.

### For whoever runs the server

- `admin unused-files [workspace]` lists, by workspace: how many files are waiting, their size, and when the next can go. It names no pages, and doesn't say which files are from Private ones.
- `admin delete-file <workspace> <file id>` deletes one now, for someone who must have it gone: a passport scan on the wrong page, say. It asks first, says which pages or versions still show it, and prints when the disk copy and the backups' copies go.
- `REMOVED_FILES=off` stops the job. Nothing is counted meanwhile. Turned on again after more than 2 days, it starts every count again.
- **[Restoring a backup](../../deploy/restore.md)** gains a step: start with it off; once the check passes, set every count to 0 (`admin unused-files --reset`) and turn it on. Devices then have 30 days to send what they hold.
- **The first month is a trial by itself.** Every file already removed starts from 0, so nothing can be deleted for 30 days. We compare the list with a few real pages in that time.

## What people see

- **Billing screen, under Storage** (owners and admins only): "Includes 310 MB of removed files. Each is deleted once it has been off every page for 30 days and page history no longer shows it (a year on this plan)." It uses the days really kept, the 90-day hold included. Left out when there are none.
  - The total counts a file only when every use of it is removed, as only that gives space back.
  - No names, since a name could give away someone's Private page. The total itself can show that a file of some size was removed; today's storage figure already shows as much when one is added.
- **"…refused until files are removed or the plan changes"** (the Billing screen and the inbox notice) is misleading once space comes back this slowly. It becomes "…until the plan changes, or removed files are deleted, which takes at least 30 days."
- **Notices of a plan change** say that files only older versions show go with those versions.
- **A block whose file can't be opened.** Today an image says "Image unavailable"; a file looks like a working link, and its download fails. A file's block will say "This file isn't available". The words don't say it was deleted, since the server gives the same answer for a file the reader may not open. Not shown when offline, or when the server fails for another reason.
- **Documents that change:** [security.md](../security.md) ("Where files live", which says removed files are kept), the privacy notice's table, one sentence in Help, the partner onboarding guide, 0060's consequences.

## Tests

Every file has positive, negative and edge-case suites, and the usual coverage floors hold.

- **Kept:** a file on its own page; copied to another page and removed from the first; on a page in the trash; on a Private page; only in a version; only in a stored copy not yet in history; on a page our schema can't read; only in updates not yet merged; two rows with the same bytes, one removed.
- **Deleted:** on the 30th day and not the 29th; after its last version expires; its space comes back once no row has those bytes.
- **Plans:** Team to Free on days 89, 90 and 91; moving up again during the hold.
- **Came back in time:** undo, a version restored, a paste on another page, an offline device that connects late; the count returns to 0.
- **The reviewers' cases:** an import stopped between writing a page and recording its files, then resumed; a database restored to before a file was put back; the server off for a month; the job run twice in a day; the switch off for two months, then on, with a file at 29 days and one put back and removed meanwhile; three deploys in a day; a save that began before the reading and landed after it; a version dated back; an agent's version changed in place.
- **Races and failures:** a page saved between reading and deleting; two servers at once; a read that fails half way; a stop in the middle; an upload whose block isn't saved yet; an account or a removed member's pages deleted during the run; a deleted workspace waiting to go.
- **Malware:** an infected file removed, and one cleared while waiting.
- **Never by accident:** random edits, undos, copies and restores over many seeds. After each, the files the app would show are read from the documents themselves, and none may be missing. Reading by bytes is compared with full decoding on every document our generator makes.
- **An older database** with files and history is upgraded, and nothing is deleted on its first day.
- **Blocks:** what a member, a guest, a history view and a link's viewer each see for a missing file, offline and on a server error.
- **Each rule is broken on purpose** once, to see its test fail.
- **Speed:** a workspace of 5,000 pages with 2,000 files and a year of versions. The daily reading, and how long the lock is held, are measured, and limits set from that.

## Order

One pull request: the migration, the job, the admin commands, the words and the tests, with decision record 0151.

By hand on staging: upload a file, remove it, and see it listed the next day.

## Left out

- **Emptying the trash** (question 5).
- **A picture copied to another page still belongs to the first.** Only people who can open the first page see it, and it goes if that page is deleted for good, as now ([0060](../decisions/0060-attachments.md), "Consequences"). The trash plan must solve this first, because it would make such deletions common.
- **Exports still include removed files** that haven't been deleted, as now.
- **A list of a workspace's files,** or finding the largest ones.
- **Storage for page text and rows,** which isn't counted.

## The reviews

Two reviewers read the first draft on 2026-12-24: one looked for lost files, the other at what people are told, privacy and operations. The first then read the new design. What changed:

- nothing is remembered between days, and days are counted instead of dates (two ways to lose a file: a stopped import, and a restored backup);
- a stored copy not yet in history counts as a use;
- the time of each count is stored with it, a gap of over 2 days starts the counts again, and changes are found by comparing rather than by time (from a second look at the new design, which the reviewer then called sound);
- the reading happens outside the lock, and the job no longer runs at every start;
- the Billing sentence said "or" where the rule says "and", and the table hid that Team usually means a year;
- the 90-day hold after a plan change, malware, and someone who needs a file gone are covered;
- the promise is limited to this job, since deleting a page for good still takes its files.

## Questions

Answered 2026-12-24: the product owner took every recommendation.

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | How long is a removed file kept? | **30 days, and as long as page history shows it.** On Team that usually means a year before the space comes back. Deleting sooner would leave holes in the year of history Team pays for, and Team has 250 GB |
| 2 | Does it count toward storage until then? | **Yes,** with the total shown. Otherwise a workspace could keep any amount in its history for free |
| 3 | A "delete removed files now" button, for a workspace that is full? | **Not at first.** It would take other people's undo and history away for good. Add it if someone gets stuck |
| 4 | Someone needs a file gone now. How? | **They write to support, and you run a command** (`admin delete-file`). It's rare, and it's worth a person checking |
| 5 | Pages in the trash never go, so their files count for ever. Change that too? | **Yes, as its own plan, straight after this one:** a button to delete a page for good, and perhaps a time limit. It decides more than files: text, comments, rows, and pictures copied elsewhere |
