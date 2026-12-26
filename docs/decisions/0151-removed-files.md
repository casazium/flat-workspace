# 0151: Files no page shows are deleted after 30 days, once page history lets go of them

- Status: accepted
- Date: 2026-12-24
- Evidence: `apps/server/src/attachments/removed.ts` and its tests, migration `0051_removed_files.sql`
- Plan: [Cleaning up removed files](../design/removed-files.md), with the product owner's answers and two reviews
- Changes: [0060](0060-attachments.md), under which a file stayed as long as its page

## Context

A file belonged to the page it was uploaded to, and went only with that page. Taking it out of the page changed nothing: it still counted toward the workspace's storage, and anyone who could read the page could still open its address.

## Decision

**A file goes once both are true:** the daily check has found it on no page for 30 days, and no version in page history shows it. Its bytes follow a week later, by the sweep there already was. On Team that usually means a year, since history is a year long.

**The server looks for ids in the stored bytes,** not in the decoded page. A page we can't read, or a kind of block added later, still counts as a use. Any page in the workspace counts, the trash and Private pages included, and so does a stored copy that history hasn't taken yet.

**Every page is read again each day.** Remembering what each named would be quicker, and could lose a file: an import writes its page before recording its files.

**Days are counted, not worked out from dates.** A gap of over two days starts every count again, so a server that was off, or a restored database, never makes a file look older than what was seen.

**The slow reading happens before the lock uploads take.** Under it, one query looks at what is new or differs since, by comparing rather than by time, and the rest is deleted at once.

**Totals only, to people and to us.** The Billing screen and `admin unused-files` never say which page a file is from: it may be someone's Private page.

### Where the build differs from the plan

- **It runs on a timer of its own,** hourly from an hour after the server starts, and takes the workspaces not counted for 24 hours. The plan put it between two steps of the nightly work and counted every 20 hours. The order never mattered for safety: a version not yet pruned keeps its files, and the sweep waits a week anyway. A check that fails before it has counted is tried again an hour later; one that fails after waits a day, as a day counts once.
- **It takes 31 findings, not 30.** From the first to the last of 31 daily checks is 30 whole days, which is what the Billing screen says.
- **It doesn't run while `BACKUP_MODE` is `restore-only`,** as on a new server being restored, besides having its own switch, `REMOVED_FILES=off`, which a restore in place relies on.
- **`admin delete-file` says what it would do, and does it with `--delete`,** as `tell-owners` does with `--send`, instead of asking a question.

### Added after the reviews

- **An import records a re-imported page's files before it replaces the page.** It used to replace the page first. An import cancelled between the two left a page naming files that were never recorded, importing again didn't mend it, and the old files, now on no page, would have been deleted a month later.
- **The operator is told when checks stop working.** Nobody reads the log, and in the first month a check that works and one that doesn't look the same. When a workspace's check hasn't got to its end for two days, `BACKUP_ALERT_EMAIL` gets an email, once a day while that lasts. The log has a line for each hour in which any workspace was checked, and one for each workspace files were deleted in, also when a check then fails or the server stops.
- **`admin unused-files` says first how the checks are going,** and the operator's health check says whether this is on, since it is easily left off after a restore.
- **A server that never stays up for an hour never checks.** The first look is an hour after the start, so that a restored database can be looked at first. Such a server emails the operator as it starts, for workspaces checked before.
- **A lost database connection no longer ends the server.** The check holds a connection for its lock while it reads, and Node ends a process for a connection's error that nobody listens to. Every service's pool listens now. The check stops when its lock is lost, and a day can't be counted twice.
- **Images on a read-only link are shown.** They never were in the built app: Caddy's policy for `/s/` allows `blob:` images (0060), but the page's own `<meta>` policy didn't, and a browser enforces both. The build now allows them in the link page alone. The browser test of this feature found it.
- **The tests that matter use the parts together:** the page editor with the server's answers, imports cancelled at each step, and a browser on the whole stack. The first tests tried each part alone, and all passed while no page showed the words at all.

## Consequences

- **Nothing can be deleted for the first month** after this is deployed: every count starts at 0.
- **An undo, or a device away for more than 30 days,** can bring back a block whose file is gone. A file's block then says it isn't available, and an image that it is unavailable. The words are the same for a file the reader may not open, as the server's answer is. A block asks again three times in about a minute, then whenever the browser is back online or its tab is looked at again.
- **A change not yet stored** in the moment before a deletion isn't seen. Preventing that would mean a lock on every save.
- **Pages in the trash keep their files,** for good until there is a way to delete them. That is the next plan.
- **A file two pages show belongs to one of them** (0060). Since [0159](0159-files-outlive-their-page.md) it stays when that page is deleted for good. A file only a deleted page had goes after 7 days, not 30.
- **A page in another workspace doesn't keep a file.** Someone in both workspaces may see it there if a page is copied across, until it goes from the workspace it was added in.
- **Exports hold removed files** until they are deleted.

## Measured

On a laptop, a made-up workspace of 5,000 pages (73 MB) with 2,000 files, 1,000 of them due:

| | Time |
| --- | --- |
| Reading every page | 2 to 2.5 s |
| Reading 60,000 versions (881 MB), when a file is due and no known version shows it | 27 s |
| Holding the lock uploads take, with nothing saved meanwhile | under 0.1 s |
| The same, with 300 pages saved during the check and 500 files due | 1.7 s in one go, so it takes 200 at a time |

The server's other work never waited more than 9 ms for it there. One page of 32 MB, the most a page can hold, kept it waiting 0.6 s. A file already known to be in a version is not looked for again while that version lasts, so the long reading happens only on days when something may go.
