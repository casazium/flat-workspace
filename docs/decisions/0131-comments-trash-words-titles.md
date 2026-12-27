# 0131: Comments out of the way, the trash as a screen, plain words and tab titles

- Status: accepted
- Date: 2026-12-22
- Plan: [UI polish](../design/ui-polish.md), step 6; [its details](../design/ui-step-6.md)
- Changes: where the trash opens ([0123](0123-screens-open-in-view.md)), and what the app calls MCP's tokens

## Context

Three reviews of the app found a comments column on every page, even with nothing in it, a reply form under every thread, the trash opening beneath the sidebar's last links, and settings that spoke of tokens, endpoints and MCP. Every browser tab said "Decklepad". Planning the trash found a fault as well: a page put in the trash with its parent was listed on its own, and the server refused to restore it before the parent.

## Decision

- **Comments are beside a page only when it has open ones, or when they're asked for.** Whether the column opens is decided once, as the page opens. A comment that arrives later changes the count on the header's button and nothing else, so the text never moves under someone reading or writing.
- **A click on commented words doesn't open the column.** It marks the thread, and the button then opens there. That click is as often to edit the words.
- **Reply is a button that opens the form.**
- **The trash is a screen at `/trash`,** with one line for a page and all that went with it. The query works this out on the device: it walks down from each trashed page, and leaves out any page that is under another in the trash. Restoring the line brings back what went at the same moment, as the server does. Until that has reached the device, the screen leaves it out by the moment the page went, read from the device's rows as the page is put back. It was once taken from what the screen showed, which could be a step behind: a page inside then had a line of its own for a moment (changed 2026-12-27, after a browser test failed this way in CI).
- **The tab names what is open, then the app.** A Private page is only "Private page" (or "Private database"): browsers keep titles in their history, which signing out can't clear.
- **The app says "access key" and "AI service",** and names MCP's switch for what it does: "Let members connect their own AI tools". What the server answers to AI tools keeps "token" and "MCP", the words of their protocols, and so do the API's fields and our code.
- **A filter that has no value yet doesn't warn** that it isn't working.

## Options considered

- **Remember whether the column was open,** for each page or person. More state for little: a page with open comments is one where they matter.
- **Open the column when the first comment arrives.** It shows the comment sooner, but narrows the text someone may be typing in.
- **Let the server restore a page whose parent is in the trash,** at the top of the workspace. It would come back somewhere it never was, perhaps seen by other people.
- **Titles for Private pages too.** Handy with many tabs, but it leaves the most private titles on a shared computer.

## Consequences

- The titles of pages that aren't Private stay in the browser's history, as any site's do.
- A guest's device can't know that a page's parent, not shared with them, is in the trash. The refusal then says so in its own words.
- Nothing can be deleted for good from the trash yet. That can't be undone, and needs a decision of its own.
