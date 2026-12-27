# 0166: A page on moving from Obsidian

- Status: accepted
- Date: 2026-12-26
- Evidence: `apps/web/src/site/text/from-obsidian.md`, `apps/web/src/site/from-obsidian.test.ts`
- Follows: [0150](0150-the-public-site.md)

## Context

The owner asked for a page on moving from Obsidian to a team workspace. The site named no other product until now. Someone can keep their own notes in Obsidian and share a team's work in Decklepad, so the page is written for people who may want both. Our importer reads folders of Markdown with links in double brackets already ([0152](0152-links-in-double-brackets.md)).

## Decision

**One page of text at `/from-obsidian`,** linked from the foot of every page, from Help's "Bring your work over", and from "Check before you move" on the home page. It isn't in the top bar.

- **Nothing negative is said of Obsidian,** as the owner asked. No table sets the two side by side, and no limit, cost or lack of theirs is named. The page says what Obsidian does well and that people may want both.
- **It says what we lack:** our sync isn't end-to-end encrypted, and there are no plugins.
- **What it says of our import is tested.** A small folder of ours goes through the importer, and each claim's words are held against what comes out.
- **It says to start with one project's folder,** and that hidden folders are left out, so a vault's settings, plugins and deleted notes don't come along ([0167](0167-hidden-folders-and-math-on-import.md)). It also says that a hidden note we can't be sure of stays readable ([0152](0152-links-in-double-brackets.md)).
- **What it says of Obsidian is from Obsidian's own pages,** which it links to, with the month they were read.
- **The name only.** No logo, screenshot or wording of theirs, and a line saying we have no tie to them.

**The app and the packages still name no product.** The importer has no code for Obsidian: it reads open formats, from any source.

## Consequences

- If the importer changes what it does with hidden folders, the test of that claim fails, and the page should change with it.
- What the page says of Obsidian can go out of date, and no test notices. Read it against their pages when the site next changes, and at least twice a year.
