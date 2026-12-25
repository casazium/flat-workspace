# 0157: Lock a page before its text

- Status: accepted
- Date: 2026-12-25
- Evidence: `lockBody` in `apps/sync/src/store.ts`, `apps/server/src/deletion/saving.test.ts`, `apps/server/src/imports/back.test.ts`

## Context

A page is a row in `app.page`, and its text a row in `page_bodies.page_body` that refers to it. When the page service tidied a text, or saved an agent's change, it locked the text and then changed its row twice. On the second change Postgres checks the reference again, which locks the page. Deleting a page takes the page first, and then its text by cascade. Each could hold what the other wanted, until Postgres stopped one of them after a second.

It happened to every way of deleting pages for good (a member's own, a removed member's Private pages, a deleted workspace, a deleted account) and to taking an import back. Whichever Postgres stopped failed as a whole, so nothing was half done. In a test of each, it was the deletion. CI came across it twice in one day.

## Decision

**Whoever needs both locks the page first, then its text.** The page service now does so before it tidies a text, repairs one, or saves a change that keeps a version. Its lock is the weakest one that works (`FOR KEY SHARE`), so a page can still be renamed, moved or put in the trash meanwhile. Deleting it waits until the save is done.

Two places still lock the text first, and are safe for other reasons:

- **Noting mentions** holds the workspace's access lock, shared. Everything that deletes pages for good, or takes an import back, holds that lock alone, so the two never run at once. Anything new that deletes pages must take it too (`lockWorkspaces`).
- **A page's first text** is a new row, which a deletion can't see until it's saved, so the deletion never waits for it.

## Not chosen

- **Locking texts first in each deletion.** Pages below a deleted one go by cascade, so each deletion would have to find them all first, and the next one written would have to remember to.
- **Trying again after a deadlock.** It would hide the fault, and cost each side a second.

## Cost

One more short query each time a text is tidied (once a page has been left alone) or repaired, and for each save that keeps a version, such as an agent's change or a restored version. Ordinary saves add a row and aren't changed.
