# 0198: The import, one step at a time

- Status: accepted
- Date: 2026-12-31
- Carries out: part 3 of [the guided import plan](../design/guided-import.md), approved 2026-12-24
- Changes: [0062](0062-import-screen.md) (the import screen)
- Evidence: `apps/web/src/imports/*.test.*`, `apps/server/src/imports/after.test.ts` and the end of `imports.test.ts` there; "a messy folder" and "Back and Forward" in `apps/web/e2e/import.spec.ts`

## Decision

The import screen shows six steps, one at a time, with a line at the top saying which this is.

1. **Where it goes.** "Just me, to try it" comes first and is chosen unless changed; then "The team". A page to put them under can be chosen, from that section's pages.
2. **Bring your files.** With how to get them out of most tools, and a link to the check that uploads nothing.
3. **What we found.** The report, the most common things first.
4. **Your tables.** Only those with something to decide; the rest are folded away. With none, the import starts from step 3.
5. **Moving.** How many pages and rows are written, of how many.
6. **Look it over.** Three to five pages worth opening, and what's in each; what to put right by hand, and on which pages; then inviting people, or taking a private import back and importing it for the team.

The choices behind it:

- **The server's job says which step an import is at.** The browser's history holds only which step was looked at, so Back and Forward work without changing the address. A step that's over says so and leads to the one the import is at. It never shows buttons that would act on something already started.
- **Table choices are saved as they are made,** on the import itself (`import_job.draft`, migration 0060; `PUT /api/imports/:id/choices`), checked just as the start checks them. One save goes at a time, the newest choices last. Starting still sends every choice, so a save that failed costs nothing unless the tab closes, and the screen says that. The draft goes when the import moves on in any way. When a save or a start is refused, the screen reads where the import is now, since it may have been started or cancelled elsewhere.
- **What needs deciding:** a folder that could be a database, a column the readers weren't sure of, or one that another reading would change. A column of whole numbers can also be read with a decimal comma, but every cell comes out the same, so it's no longer pointed at. It can still be chosen: a later import into the same table goes by it.
- **Pages worth opening** are those with the most things changed on the way, the most links, the most tables, and the largest database, in turn. A re-import names only what it wrote. Ties keep the export's order.
- **What to put right by hand** is a list of kinds of finding in the import's report that a person would mend, such as an image that wasn't in the export, and every file that couldn't be read. Differences that work, such as a link showing its page's own title, aren't listed.
- **Both lists are worked out once, when the import ends, and kept with its result** for the 30 days that is kept. Pages are named as they are at that moment, and a page deleted for good is taken out ([0164](0164-delete-for-good.md)). If they can't be worked out, the import is done all the same, without them.
- **Only the member who ran the import sees those lists and the draft.** An owner or admin can cancel another member's import or take it back, and needs neither to do it; the lists can name pages deep in someone's Private section.
- **Each new step moves the keyboard and screen readers to its name,** unless they are elsewhere on the page. Counts aren't read out as they change.

## Alternatives considered

- **A page of its own for each step** (`/import/tables`): an address can be opened when the import isn't there, or is somebody else's. History entries can't be shared, so there's nothing to explain.
- **Keeping the choices on the device:** they would be lost on another one, and couldn't be checked until the start.
- **Working the lists out each time the screen opens:** the uploaded files are deleted when the import ends, and with them what the lists come from.

## Known limits

- Trying it privately first costs dropping the files a second time for the team: the upload is deleted when an import ends. The choices made for its tables are filled in again ([0199](0199-keep-an-exports-table-choices.md)).
- An export imported for the team, then a later version imported with "Just me", updates the team's pages and puts new ones in Private pages. Step 3 says where what's new goes.
- Choices saved in one tab don't show in another already open. The last saved are kept, and the start uses those of the tab it was pressed in.
- An export of this product's own names no pages worth opening, and nothing to mend: it is written back as it was ([0119](0119-importing-a-workspace-export.md)).
- The plan asked to watch one person move a folder of their own before building this. That hasn't happened yet, and is still worth doing.
