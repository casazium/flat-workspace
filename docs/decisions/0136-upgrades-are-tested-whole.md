# 0136: Upgrades are tested whole, and signing out reaches every tab

- Status: accepted
- Date: 2026-12-23
- Extends: [0098](0098-signing-out-offline.md) (signing out offline) and [0121](0121-changes-wait-for-their-owner.md) (changes wait for their owner)
- Evidence: `packages/db/src/older-database.ts`, `packages/db/src/upgrade.test.ts`; `apps/server/fixtures/older-apps/`, `apps/server/src/upload/older-apps.test.ts`; `apps/web/e2e/tabs.spec.ts`, `Workspace.signout.test.tsx`; `apps/web/src/offline/delete-database.ts`; `NewWorkspace.test.tsx`, `workspaces.spec.ts`

## Context

Every migration has a test of its own, on rows made for it. Nothing took one database, with rows as each version left them, through all of them. And every upload test sends what today's app sends, while a device that has been offline, or a tab left open, sends what its own version did. Both matter from the first team that keeps its work here.

Two tabs of one browser share the session and everything the device keeps. A sign-out made offline told the other tabs. One made online didn't: the other tab saw its rows go, and said "You aren't a member of this workspace any more" to someone who had only signed out.

## Decision

- **One small workspace grows up with the product.** `growTo(pool, version)` runs the migrations up to each of several stops in turn and writes rows as that day's server did, with a stop wherever a later migration fills in or removes rows that only a server from in between could have written. Among them are the unusual ones: a workspace id from before ids had to be ASCII, a page whose maker has left, a Private page without its owner, a title of 2,000 characters, an import into a Private section. The tests upgrade it from each stop to the newest.
- **What an upgrade takes away is listed, with the migration that means it.** Every table and column is compared before and after, and every value of every row the workspace has. A migration that changes old rows fails the test until someone adds the line. About twenty tables have no rows here, such as Google sign-ins and unfinished imports; for those only the columns are compared.
- **What an upgrade gives to old work is a snapshot to read:** each value it puts in a column it adds, or in a row it makes. A wrong default can do harm without losing anything, such as emailing everyone their old unread notifications.
- **Seeds aren't changed to suit a migration.** One that refuses an old row would refuse it in somebody's database too. New versions go at the end.
- **Old apps' uploads are recordings,** made by running each version's own code, and never edited. They are sent to a database upgraded from that version: everything in them is saved, through the API with the headers of the day too, and a change already saved before the upgrade is answered as a duplicate and not saved twice. That holds only while a change's hash stays the same from version to version, so the recorded hashes are compared too. A rule made stricter on purpose may refuse what an old app could send: moving a database into Private away from one it's related to, for example ([0117](0117-relations-and-moves-between-sections.md)). The person is told, under "Couldn't save".
- **How far back:** the versions at the end of M2, M3, M5 and M7. The server refuses changes older than 30 days, so a recording older than that shows only that the format still reads, and may be dropped when keeping it costs something.
- **Signing out in one tab signs the others out.** The browser's note of who is signed in goes when they sign out. Another tab showing their workspace loads again when it does, as it already did for an offline sign-out, and finds itself signed out. A tab at the beta terms, or of someone in no workspace, stays as it is until its next request is refused. The tab that is signing out never loads again before it has cleared the device, whichever tab notices first, and a tab that finds the session ended leaves alone the note that the person chose to.
- **Signing out waits a second at most for each file it deletes.** WebKit sometimes never says what became of a deletion while another tab has the file open. The tab signing out then stayed on the page for good, with the session over and the rows already emptied (about one run in seven of `tabs.spec.ts` on a busy Mac). The browser still deletes the file once the other tab lets go of it. Page copies are deleted the same way.
- **The "New workspace" dialog stays when the screen behind it changes.** Someone who deletes a workspace seconds after making it can be told by the server that it's gone before its rows have reached the device. The rows then show it again for a moment, and take it away. Each change of screen used to make a new dialog, which lost the name typed; if the workspace had been asked for, it was made and never opened. `workspaces.spec.ts` failed on it now and then. The dialog is now drawn in one place for both screens.

## Consequences

- Each new milestone adds a version to the list.
- A session that ends by itself also makes the other tabs load again. Changes that wait are kept, as 0121 says, if the browser could note that they wait; if its storage is full, the second tab's load deletes them, as any later load would have.
- The rows' file is emptied at sign-out, and the browser deletes it once no tab that had it open is still the same load. This was so before, with one tab too.
- These don't measure how long an upgrade takes on a large database.
