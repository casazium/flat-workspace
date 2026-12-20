# 0110: A Private import keeps its own re-import records

Status: accepted, 20 December 2026

## Context

[Decision 0063](0063-reimports.md) matches an export imported again by its name, the source key, within the workspace. Records of what an import wrote (`app.import_item`, `app.import_row`) were kept under the workspace and that name alone.

Two members can each import an export with the same name: one into their Private section, the other into the workspace. The re-import must not show either of them the other's Private records, or replace them. Leaving the other member's records alone left the second member with no records for the shared paths. Each of their later imports then made a second copy of those pages and rows.

## Decision

- An import into a Private section keeps its records under a key of its own: the name, then `private` and the owner, joined by U+001F (`recordKey` in `apps/server/src/imports/earlier.ts`). An import into the workspace section keeps the name alone.
- The section is the destination's: Private for "Private", the workspace for "top", and for an import under a page, that page's section.
- An export's name may no longer hold control characters, so it can't be typed to look like another member's key.
- Migration 0045 moves records already kept for Private pages to their owner's key. Their database rows follow through `ON UPDATE CASCADE`.
- The reader's and writer's checks that leave out records of pages the importer can't see stay in place. They still apply when a page moves into someone's Private section after it was imported.

## Consequences

- Each member's re-imports of a same-named export work against their own records, in the section they import into.
- An export imported into Private and later into the workspace (or the other way) is a new import there, not a re-import: it makes a copy in the new section and leaves the first one as it was.
