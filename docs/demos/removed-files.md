# Demo: removed files

What happens to a file taken out of a page ([decision 0151](../decisions/0151-removed-files.md)). It takes two days, as the server counts once a day.

1. On a page, type **/file** and add a small file. Take its block out again.
2. The day after, in the `server` container: `node apps/server/src/admin/bin.ts unused-files`. The workspace is listed, with the file's size and the first day it can go. The first check of a workspace only starts its counts, so on a server that has just been updated this takes one day more.
3. As an owner, open **Settings**, then **Billing**. Under **Storage** it says how much removed files hold and when they go.
4. Press undo on the page, or put the block back from **Page history**. The file opens, and the day after it is no longer listed.
5. `node apps/server/src/admin/bin.ts delete-file <workspace> <file id>` says what shows the file, and deletes nothing. With `--delete` it goes: reload the page, and its block says "This file isn't available."
