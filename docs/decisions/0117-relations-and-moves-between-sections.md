# 0117: Relations and moves between sections

Status: accepted, 20 December 2026

## Context

A relation joins two databases in the same section: `apps/server/src/upload/databases.ts` refuses one between the workspace and a Private section, or between two people's Private sections. A database's tables, including its relation properties and links (`relation_edge`), take its section with them, and each syncs to whoever can see that section ([m2-sync.md](../design/m2-sync.md), "The Private section").

A move between sections changes the section of a whole subtree. `packages/access` checks who may make it, but it knows pages, not relations, so the rule that a relation stays within one section is kept on the server for moves too.

## Decision

- **A move into or out of a Private section is refused while a relation joins a database that moves with one that would then be in another section.** The server checks this in `applyOne`, with the upload's own earlier writes in view. Both directions count, and so do relations held on either side.
- **A move that brings a relation's two sides together is allowed.** So is moving past a relation to a database that was deleted for good.
- **A deleted relation counts while something still holds the other side's rows:** its links, which are kept so it can be restored, or a view's filter on it. Deleted with neither, it doesn't count.
- **The refusal names the database in the way when the mover can see it**, so they know what to remove or move with it.
- **Deleting a relation never checks its target again**, so any relation can always be deleted, whatever its target's section or whether it still exists. Restoring one checks it as making one does.
- **A link checks both rows are in the same section** as it's made, not only its relation.

## Consequences

- To move related databases into Private, a person moves the page that holds them, or removes the relations first. Two related databases moved as two separate moves are refused at the first.
- A relation in someone else's database can hold a move. The mover asks them, or removes it if they can edit that database.
- A deleted relation with no links and no filters stays behind, and still names its target database's id. Its rows aren't named, and it can't be restored across sections.
