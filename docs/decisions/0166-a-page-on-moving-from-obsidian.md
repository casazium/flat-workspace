# 0166: A page on moving from Obsidian

- Status: accepted
- Date: 2026-12-26
- Evidence: `apps/web/src/site/text/from-obsidian.md`, `apps/web/src/site/from-obsidian.test.ts`
- Follows: [0150](0150-the-public-site.md)

## Context

The owner asked for a page on moving from Obsidian to a team workspace. The site named no other product until now. Obsidian is made for one person's notes, so its users are people who may need a shared workspace later, more than people we take from it. Our importer reads folders of Markdown with links in double brackets already ([0152](0152-links-in-double-brackets.md)).

## Decision

**One page of text at `/from-obsidian`,** linked from the foot of every page, from Help's "Bring your work over", and from "Check before you move" on the home page. It isn't in the top bar.

- **It says when to stay,** and where Obsidian does better: files on your own computer, plugins, and sync that is end-to-end encrypted, which ours isn't.
- **What it says of our import is tested.** A small folder of ours goes through the importer, and each claim is held against what comes out.
- **What it says of Obsidian is from Obsidian's own pages,** which it links to, with the month they were read. It gives none of their prices.
- **The name only.** No logo, screenshot or wording of theirs, and a line saying we have no tie to them.

**The app and the packages still name no product.** The importer has no code for Obsidian: it reads open formats, from any source.

## Consequences

- What the page says of Obsidian can go out of date, and no test notices. Read it against their pages when the site next changes, and at least twice a year.
