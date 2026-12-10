# 0049: Views: filters, sorts, the board and manual order

- Status: accepted
- Date: 2026-12-10
- Evidence: M3 PR 4.
  - `packages/schema/src/order.ts` (`keyBetween`) and `index.ts` (the `title` reference, `hiddenPropertyIds`, view limits), with their tests.
  - `apps/server/src/upload/databases.ts` and its tests: the server's checks on a stored view.
  - `apps/web/src/database/`: `views.ts`, `DatabaseView.tsx`, `DatabaseBoard.tsx`, `ViewControls.tsx`, and their tests.
  - `apps/web/src/rows/databases.ts` and `databases.views.test.ts`, which run on PowerSync's real upload queue.
  - `apps/web/e2e/views.spec.ts`, on the whole stack in Chromium and WebKit, with a phone-sized touch screen.

## Context

The [M3 plan](../design/m3-databases.md), step 4, asks for several views per database: filters and sorts on every type, a board whose cards are dragged between columns, and manual order. Its answers settle three rules: there is one manual order per database (question 3), at most 50 views (question 4), and a board groups by a select only (question 5). Filters and sorts run on the device with `packages/formula`, which [the evaluator semantics](../design/formula-semantics.md) define.

## Decision

**Views are stored with the database and shared.**
- A view is a row in `database_view`, so everyone who sees the database sees its views, its filters and its sorts.
- Only which view is open is per device. It is kept in `localStorage` under `fw1:view:<database id>`. If storage refuses, as private browsing may, the view stays open until the page is left.
- A view change shows at once. Changes not yet read back from the device's database are kept in memory. A second change builds on the first even before the first is read back; the end-to-end test found that otherwise a quick second change undid the first. A change whose write fails is dropped from the screen and reported.

**What a view holds.**
- `filters` (at most 50) and `sorts` (at most 20) may name a property or `title`, the row's name. `title` isn't a property id, so the server's check skips it, and it can't be hidden or group a board.
- `hiddenPropertyIds` (at most 200, the property limit) lists properties a view doesn't show. It defaults to empty, so views stored before this change still parse.
- Every property a view names must exist in the database, and a board's grouping must be a select. The server refuses anything else as invalid. A property deleted later leaves the view stored as it is; the device notes what it can't apply.

**Filters and sorts follow the evaluator semantics.**
- Filters use `prepareFilter` from `packages/formula`, and a row is shown when it matches every filter. The semantics' rules apply as written. For example, "is" and "is not" never match a blank cell, except on items (multi-select and person), where "doesn't have" matches a row with none.
- A filter isn't applied, and the view says why, when:
  - its property is gone, or is a type views can't filter on yet (formula, rollup and relation wait for PR 5);
  - its operator doesn't fit the property;
  - it has no value yet;
  - its value can't be decoded. Following the semantics, an undecodable value matches nothing, with a warning.
- Sorts rank rows with `groupRows`, one sort after another. Rows that tie are ordered by the manual order, and then by id. A select sorts by its option's name (semantics section 7), a person by name, and a checkbox puts unchecked first.
- Workspaces have no time zone yet, so dates are compared in UTC. When workspaces get a time zone, the view's context changes in one place (`UTC` in `views.ts`).

**Manual order is the database's, one for all views.**
- A row's place is the page's `sort_key`. `keyBetween(before, after)` in `packages/schema` gives a key strictly between two others. It never ends in "0", so there is always room for another key below it. A fast-check property test checks it over 2,000 cases.
- When rows share a key, which concurrent moves on two devices can cause, `placement` re-keys only the run that ties. A move writes only the moved row's key, unless such a tie needs re-keying.
- A table can be reordered only in a view with no sorts, by a drag handle or Alt with the up and down arrows. A sorted view hides the handles, since its order isn't the manual one.

**The board.**
- A board has one column per option, plus "No value" first. A card whose option was removed shows under No value.
- Dropping a card writes its new place and its new value in one transaction. Under a sort, a card can change column but not its place within one.
- Columns show 50 cards at a time, with "Show more" for the rest.
- The keyboard can do everything a pointer can:
  - Enter opens a card, and the arrows move between cards;
  - Alt with left or right moves a card to the next column; Alt with up or down moves it within its column;
  - focus stays on the moved card, and a live region says where it went.
- Drag uses pointer events, with no drag-and-drop library. A mouse or pen picks a card up after it moves 5 px; a press that doesn't move opens the card.
- **On a touch screen, a card is lifted by a 250 ms long press.** A finger that moves sooner scrolls the board, as phone boards usually do, since a column full of cards would otherwise not scroll. Once a card is lifted, the board cancels touch moves so the page holds still. `pointercancel` drops the drag. The end-to-end test runs a real touch drag in Chromium at 390 × 844. WebKit can't send a moving touch from Playwright, so there the same events are sent to the page.

**Couldn't save** names a refused view change by its view: "Adding", "Changing" or "Deleting the view “Board”". A refused move is named as a move of its row.

## Consequences

- PR 5 adds filters on formula, rollup and relation properties, and their sorts, through the same `applyView`.
- A view's settings are shared: a person who wants a private filter makes a new view. Per-person views aren't in the plan.
- With a time zone per workspace, the zone context in `views.ts` will come from the workspace.
- Manual order is shared by every view. A board's order within a column is the same as the table's.
