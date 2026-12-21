# 0120: Exporting a workspace on the server

Status: accepted, 21 December 2026

## Context

The archive's format is in [decision 0116](0116-workspace-export-format.md), and importing it in [decision 0119](0119-importing-a-workspace-export.md). This record covers making one on the server and handing it over: who may, what it reads, where it is kept, and for how long ([docs/design/workspace-export.md](../design/workspace-export.md), "Making the export").

## Decision

- **Who.** Owners and admins export the workspace as they see it: its pages and their own Private pages. A member exports only their own Private pages. A guest exports nothing. That is asked in one SQL condition (`ENTITLED`) when the export is asked for, at every renewal while it is made, when it becomes ready, at each download, and every minute for exports kept. The snapshot asks it again inside its own transaction.
- **A snapshot first, then the archive.** Everything read from the database is read in one repeatable-read, read-only transaction and spooled to a work folder. The transaction then ends, before any page is written or file copied. A query is stopped when the export is cancelled, and none may take over 5 minutes.
- **Which pages** is `READABLE_PAGES_SQL`, the same rule that serves pages. Databases, rows, comments and files are read by the ids of those pages only.
- **Which tables and columns** is one list, `SNAPSHOT_TABLES`. A test runs the snapshot as a database role that can read nothing else, and another fails when a migration adds a table or column that isn't sorted into "read" or "not read".
- **Names** are those the app shows: current members by name, people from before accounts by the name they had then, anyone else as "A former member" or "A deleted account". Never an email address.
- **Files left out:** one found to hold malware; one not checked yet, on a server that checks files; and one missing from the disk. `workspace.yaml` names each. A page whose stored text can't be read is named there too, and the rest is still exported.
- **Files aren't pinned.** The unused-file sweep deletes a file a week after it was first found unused, far longer than an export runs, so a second mechanism would protect nothing. If a file does go while an export is made (a malware rescan can remove one), the export fails and can be asked for again.
- **Our own ZIP writer.** `fflate`'s streaming writer has no ZIP64, needed past 4 GB or 65,535 entries, so `exports/zip.ts` writes the records itself. Text is compressed; attachments are stored as they are.
- **A worker thread writes the archive**, with 1 GB of memory and none of the server's environment. A formula or page too big for it fails that export, not the server. Stopping an export ends the thread.
- **The job** is a row with a lease. The server making it holds a random token and renews the lease every 5 seconds; a lease that lapses (60 seconds) lets another server start the job again. The token also names the job's files, so two servers never write to one file. A server doesn't take up again a job it is still making. One closing in order hands its jobs back at once. What a server that died left of a job is deleted when the job is ready. A job started three times without finishing is given up.
- **On disk** in `exports/` beside the attachments, readable only by the server's user, left out of backups and never looked in by the attachments' sweep.
- **Kept 24 hours**, and deleted sooner when the same person's next export of that workspace is ready, when they delete it, or, within a minute, when they are removed or demoted, or their account or the workspace is deleted. The row is changed before the file goes. Records of finished exports are deleted after 30 days, but for those an operator made.
- **Limits:** one at a time and 3 a day for each person (failed ones aside, to 10 a day of any kind); 2 at once across every server; and none without free disk of twice its size and 1 GiB more. The size counts bodies, rows, comments, and each file once under every name it has, as the ZIP does. An export under way stops if free disk falls under 512 MiB. Exports don't count toward storage.
- **Memory.** Bodies are read one at a time. The rows of a few databases are held at once: the one being written, those its relations reach (its formulas and rollups need them), and the last two read. So it grows with the largest group of related databases, not with the workspace.
- **The download** is for the person who asked, signed in. Anyone else, an owner included, gets the 404 a missing export gets.
- **`admin export --as`** makes the export that person would get, through the same code, into a file only the operator's user can read. It refuses to write into the attachments' folder, which is backed up. It records whom it was for and the name the operator gives with `--by`; the record is kept until that person's account or the workspace is deleted. The name is the operator's word: anyone who can run the command can read the database anyway. It isn't shown to the person or counted in their day.
- **The importer's entry limit** for a ZIP of ours is 340,000 rather than 5,000, so an export of thousands of pages can be read back. Loose files, and any other ZIP, keep 5,000. A long list is read with pauses, so it doesn't hold up the server.

## Consequences

- An export is the workspace as it was. A page moved into Private or deleted afterwards stays in the file until the file is deleted, and in any copy already downloaded.
- An export can be larger than an import takes: 500 MiB for the upload, 20,000 pages, 200,000 rows. Exporting still works; importing it refuses before writing anything, and says which limit.
- A file found to hold malware after an export was made is still in that export, for at most a day.
- Someone removed while downloading finishes that download; the next is refused.
- A new table or column fails a test until someone decides whether exports hold it.
- No new dependency.
