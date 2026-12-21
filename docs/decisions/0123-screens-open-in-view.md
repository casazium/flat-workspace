# 0123: What a link opens is in view

Date: 2026-12-21. Status: accepted.

## Context

The page list and the page scrolled together, as one long window. In a workspace of 1,000 pages the list is several screens tall, and Export, Import, Members and the rest are at its end. Pressing one opened its screen at the top of the window, out of sight above: found on staging, where Export "looked as if nothing happened". Opening a page from low in the list did the same.

## Decision

- **Beside the page, the page list scrolls on its own** and stays the height of the window, as the phone's drawer already does.
- **Following a link inside the app opens what it leads to at the top,** as loading a page does. Back and forward are left to the browser. A link to a place on the page already open (a comment, a block) is left to the page, which brings that place into view.
- **What a button at the end of the list opens below itself is brought into view:** the trash, and the question asked before signing out with unsaved changes.

## Not chosen

- **Keeping the last links always on screen.** Up to eleven of them would take several lines from every list, and the trash and the sign-out question open below them.

## Consequences

The page list keeps its place while the page scrolls, and the other way round. Its links are still at its end, so a long list is scrolled to reach them.

Going back to a long page may land above where the reader was: the browser restores the position before the page's text has loaded again. Remembering it ourselves is a change of its own.
