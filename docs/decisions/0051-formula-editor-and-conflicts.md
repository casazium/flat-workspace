# 0051: The formula editor, formula edits and lost edits

- Status: accepted
- Date: 2026-12-10
- Evidence: M3 PR 5b.
  - `packages/schema/src/title.ts` (`TITLE_NAME`, `formulaReferences`) and its tests; the server's formula check in `apps/server/src/upload/databases.ts` now uses it, tested in `databases.test.ts`.
  - `apps/web/src/rows/databases.ts`: `addFormula`, `setFormula`, `dismissConflict`, conflicts in `database()`, and the local-only `formula_chain` table in `schema.ts`. Tested on PowerSync's real upload queue in `databases.formulas.test.ts`.
  - `apps/web/src/database/`: `FormulaEditor.tsx`, `diagnostics.ts`, and the changes to `NewProperty.tsx`, `PropertyMenu.tsx`, `DatabaseTable.tsx` and `DatabaseView.tsx`. Tested in `formulas.test.tsx` and `diagnostics.test.ts`.
  - `apps/web/src/workspace/unsaved.ts`: formula changes in "Couldn't save".
  - `apps/web/e2e/formulas.spec.ts`, on the whole stack in Chromium and WebKit.

## Context

The [M3 plan](../design/m3-databases.md), step 5, asks for the formula editor with diagnostics, and `property_conflicts` for a losing formula edit. PR 5a ([decision 0050](0050-relations-and-rollups.md)) evaluated formulas on the device but couldn't make or change one.

The server's half is [decision 0046](0046-database-write-contract.md)'s write contract:
- a definition is created at revision 0;
- an edit names the revision it builds on (`baseRev`), or the operation it follows (`afterOpId`) by the same person on the same device;
- an edit that names neither the current revision nor a chain to it loses: the server keeps it in `property_conflicts` for its author, who may dismiss it.

The plan left open whether a formula may read each row's name.

## Decision

1. **Formulas may read each row's name, as `[Name]`.** The title has a derived property id (`titlePropertyId`), so a stored formula refers to it by id like any property. `formulaReferences` gives the device and the server the same list of names a formula may use: the database's properties, deleted ones included, then the title. A formula can't refer to another database's title.
2. **The editor shows names and stores ids.** A person types `[Price] * 2`, with commas or semicolons between arguments; the editor stores `[#p_…] * 2` with semicolons (`toStored`), so renaming a property never breaks a formula. Problems show as the person types, each with its words in `diagnostics.ts` and, where the formula package offers one, a one-click fix. Calls with the wrong number of arguments are checked on the typed text so the message points at what was typed. A comma between two numbers, such as `SUM(1,5)`, is a warning, not an error.
3. **A preview, not a save, shows results.** The first 3 rows' results show under the formula as it is typed, computed on the device from the draft.
4. **An edit names the revision the person was shown.** The editor records the revision it opened with. If someone else's edit arrives while it is open, the editor says so and offers "Load theirs"; saving anyway names the old revision, so the server keeps theirs and sets this one aside. The device never quietly builds on a revision the person didn't see.
5. **A person's own quick edits continue each other.** The device keeps, per formula, the last edit it queued and the revision that edit built on, in a local-only table (`formula_chain`, never uploaded). An edit from that same revision, while the device still holds it, names the last edit as `afterOpId`, so two saves before the first comes back don't conflict with each other. Saving the source unchanged writes nothing and doesn't join the chain, since PowerSync drops an empty change and the next edit would follow an operation the server never received.
6. **Lost edits are shown to their author, under the database.** A notice names each formula with a lost edit; it opens the formula's editor, which lists each lost edit with "Use mine" (load it; saving dismisses it) and "Dismiss". A dismissal is a delete on `property_conflicts`, queued like any write. A lost edit also shows in "Couldn't save", which says it is kept with the formula.
7. **The editor is for editors.** Viewers see results and their own lost edits' names, but no editor. A formula whose definition hasn't synced, or that was written for a newer formula language, can't be edited on this device.

## Consequences

- A formula with `[Name]` works on the server's checks and on every device, and a database's rows' names can't be confused with a property called "Name": the title is listed last, so `[Name]` with a property of that name is reported as ambiguous, with both ids offered.
- `formula_chain` is per device and cleared on sign-out with the rest of the local database. Losing it costs at most one avoidable conflict.
- The editor can't show a diagnostic the server would give that toStored and the arity check don't: the formula package's corpus test checks that what `toStored` produces passes `validateStored`.

## Alternatives considered

- **Building each edit on the newest revision the device holds.** Simpler, but an edit made over someone else's change, unseen, would overwrite it. Rejected (point 4).
- **Loading someone else's edit into the open editor.** It would throw away the person's draft. The editor says so instead and loads it on request.
- **Not reading row names in formulas.** Many formulas need a row's name (labels, keys). It costs one derived id. Accepted.
