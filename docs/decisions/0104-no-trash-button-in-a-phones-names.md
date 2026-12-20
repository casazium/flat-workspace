# 0104: No × in a table's names' column on a phone

- Status: accepted
- Date: 2026-12-19
- Evidence: `apps/web/src/database/DatabaseTable.tsx` (the title cell) and the "on a phone" tests in `DatabaseTable.test.tsx`; a row's page offering Move to trash in `apps/web/src/workspace/Workspace.database.test.tsx`; in `apps/web/e2e/phone.spec.ts`, "an editor's row shows its name beside Open, with no × to crowd it" and the drawer test "a page list longer than the screen scrolls in the drawer down to its last links" in `apps/web/e2e/phone.spec.ts`.
- Found in: [the iPhone fix, checked on the phone](../drills/2026-12-19-devices.md#the-fix-on-the-phone).

## Context

- On a phone the names' column is 150 px (`PHONE_TITLE_WIDTH`), narrow enough to leave a column of cells beside it on a 375 px screen.
- In it, an editor's row shows its drag handle, its name, Open and ×. What a finger touches is at least 44 px wide, so Open and × take 88 px, and with the handle, the gaps and the padding the name was left 10 px: on the iPhone, "Untitled" showed as "U", and a tap meant for the name opened the row instead.
- The row's own page, behind Open, has Move to trash.

## Decision

- **In a window 720 px wide or less (`useNarrow`), the names' column has no ×.** The name gets 60 px, measured in Chromium at 375 px (10 px with ×): a short name shows whole, a longer one ends in "…". Trashing a row there goes through its page. Wider than 720 px (a desktop, a tablet, a phone turned sideways) the column is 280 px and keeps ×; a desktop window narrowed under 720 px loses it too.
- The column stays 150 px: wider, it would push the first column of cells off a 375 px screen.

## Consequences

- Trashing a row on a phone takes a step more: Open, then Move to trash.
- The same check seemed to find the drawer cut short on the iPhone, its last links out of reach. It wasn't: through iPhone Mirroring, drags select text and a few scroll-wheel ticks barely move the list, but a long run of them scrolled it to "This device" and "Sign out" on the phone, and "This device" opened. Chromium and WebKit at a phone's size scroll it there too, now tested. No change to the drawer.
