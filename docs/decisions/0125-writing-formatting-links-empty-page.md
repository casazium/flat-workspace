# 0125: Formatting, links and the empty page

- Status: accepted
- Date: 2026-12-21
- Plan: [UI polish](../design/ui-polish.md), step 2

## Context

All three reviews found that selecting text offered only "Ask AI" and "Comment". Bold and the other marks were there only for those who knew the keys, and nothing at all made a link. A new page was a blank line with no hint, and a drag handle showed beside it whether or not the pointer was there.

## Decision

- **The selection toolbar formats.** Bold, Italic, Underline, Strikethrough, Code and Link come first, then Ask AI and Comment where those are on. The toolbar shows for any selection on a page the reader can edit, whether or not AI or comments are available.
  - Each button says whether its format is on (`aria-pressed`) and names its keys (⌘B or Ctrl+B).
  - A press leaves the keyboard in the page, so the selection stays and presses can follow one another.
  - A format that can't go on the selection, such as a selection in code, leaves its button off.
- **Marks go on text only.** A mention, a line break or another piece inside the text never takes bold or a link. Our schema allows no marks on them, and the stored copy would quietly drop them. A selection that covers some code formats the text outside the code.
- **A link takes what people type.** `example.com` is stored as `https://example.com` and `ada@example.com` as `mailto:ada@example.com`. Anything `isSafeUrl` refuses is not stored, and the form says so.
  - The form belongs to the selection it was opened on: selecting other words closes it.
  - An existing link can be changed, opened or removed. Removing takes off the whole of each link the selection touches.
- **Links open in a new tab**, never in the app's own. This happens on Ctrl-click or ⌘-click, from the toolbar, or on any click where the page can't be edited. A plain click on a page being edited puts the cursor in the link. An email address opens the mail app without leaving an empty tab.
- **An empty page says how to start:** "Write here, or type / for headings, lists, tables and more." The hint is drawn with CSS from a decoration and never stored. It shows only where the page can be edited. The page's text arrives before the editor opens, so the hint doesn't flash on a page that has text.
- **The drag handle shows only on a block under the pointer**, and never on an empty page. Its `display: grid` had overridden `hidden`.
- **On a phone** the toolbar sits 8px above the keyboard, measured from the bottom, so a second line grows upwards and stays in view.

## Consequences

- If a page stops being editable while the toolbar is up, the toolbar goes, and its buttons change nothing.
- A selection that runs over a mention links the text either side, so the stored document has two links with the same address.
- Keys are unchanged: Mod-B, Mod-I, Mod-U, Mod-Shift-X and Mod-E as before. Links have no key yet.
