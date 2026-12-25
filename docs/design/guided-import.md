# Plan: a guided import for a team that is moving

Status: **approved 2026-12-24 with the recommended answers** (questions at the end). An independent reviewer read the first draft, and it changed ("The review").

## Goal

A team can bring its work over from a folder of Markdown, CSV and HTML, see honestly what will change before anything is written, and finish without our help.

Moving is the main thing that stops a team from switching. The importer reads open formats well ([M4](m4-import.md)), but the screen is one long page written for someone who knows what an import is, and common ways of writing links are lost without a word.

Done when:
- links written `[[like this]]` work after an import;
- the report never says something carried over when it didn't;
- one person can move a messy folder of several hundred files, from the first drop to inviting the team, with no help;
- an import can be taken back.

## Today

A small folder, made up for this plan, was run through the real importer. It uses things people commonly write in Markdown notes.

| In the folder | What arrives | What the report says |
| --- | --- | --- |
| `[[Launch plan]]`, `[[Launch plan\|the plan]]`, `[[Launch plan#Dates]]` | Plain text with its brackets. **No link works** | **Nothing** |
| `![[logo.png]]`, a picture | Plain text. The picture isn't imported, as no page uses it | "Carries over exactly" |
| `![[Launch plan]]`, a page shown in another | Plain text | Nothing |
| `> [!warning] Careful` | A quote showing `[!warning] Careful` | Nothing |
| `==marked==`, `$$ math $$`, `^a-label` | Plain text with its signs | Nothing |
| `%%a hidden note%%` | **Visible text** | Nothing |
| `aliases:` at the top of a page | A field. Links that use the other name don't work | Nothing |
| A table column naming pages or another table's rows | Text | "Sure" |
| `[Plan](Projects/Launch%20plan.md)`, an ordinary link | Works. Inside a sentence it shows the page's own title | Correct |

The summary said **"94% of what we found carries over exactly"** about a folder where every `[[link]]` was broken. That is the first thing to fix: people decide to move on that number.

Three more gaps matter to a team that is moving:

- **No way back.** An import can be cancelled while it runs, but what it wrote, finished or not, can only be cleared up page by page.
- **Moving in parts breaks links.** A page whose file hasn't changed is skipped on a second import, so a link to a page that came later stays broken.
- **Nothing after "done".** The result lists what was made. It doesn't say what to look at, or what to do next.

## Rules

- Open formats only, from any source. The screens and the code name no product, and we consult no product to design them.
- No new dependency is planned. `[[…]]` is read by a small addition of ours to the Markdown reader.
- Every reader change comes with fixtures written in-house, and no construct's fidelity score drops.
- An import never overwrites what someone changed here ([0063](../decisions/0063-reimports.md)).

## 1. Links in double brackets

Read in Markdown files, outside code. Everything else stays as it is.

| Written | Becomes |
| --- | --- |
| `[[Name]]` | A link to that page, shown as any page link is |
| `[[Name\|words]]` | The same. The page's own title is shown, and the report says so, as for ordinary links today |
| `[[Name#Part]]` | A link to the whole page, reported |
| `![[picture.png]]`, `![[file.pdf]]` | The picture or file. A size after `\|` is left out and reported |
| `![[Name]]` | A link to the page, reported: pages don't show other pages inside them |

**Which page a name means,** in this order:

1. a path from the file's own folder, or from the top of the import;
2. the one page with that name anywhere in the import, ignoring upper and lower case; if there's none, the one table; if there's none, the one folder;
3. the one page that lists the name under `aliases` at its top.

- **Several match:** the one in the same folder is used. If there's none, it isn't linked, and the report lists the name and the files it could mean. We don't guess.
- **Nothing matches:** it is read exactly as it is today, and the report counts it. So `[[1, 2]]` in a sentence about lists isn't damaged. The reader works on one file at a time and can't know what the others hold, so it hands on both readings, and the choice is made once every file is known.
- **A table the person then leaves out** is no longer there to link to. The link becomes text saying so. The count of links is made before that choice, so it doesn't change.
- **Only when importing files.** AI tools and Chat write Markdown through the same reader, and there `[[…]]` stays text, as now. So does our own export format, where it is always something a person typed.

**In tables:** in a Markdown table the `|` must be written `\|`, or the table's own rules split the cell there, before links are looked for. That is reported. A CSV cell holding only `[[Name]]` is read as the name.

## 2. An honest report

- **Report what isn't understood.** Highlights, math, labels, hidden notes and callouts with a title each get a line, with a plain sentence and the files they're in.
- **Read what we can:**
  - a callout with a title becomes a callout, with the title as its first line in bold;
  - `==words==` becomes bold, as highlighted text in HTML does today, only with no space just inside the signs, so `a == b and c == d` is left alone;
  - hidden notes are **left out and reported**, as HTML comments are today, since showing one could reveal something private. Only clear forms count: `%%` around words, with no space just inside and no letter or digit just outside; a note with its line to itself; and a block between two lines holding only `%%`. So `100%% … 50%%` is left alone, and a line that starts with `%%` and is left alone is reported;
  - math and labels stay as text.
- **A file no page uses** no longer counts as carried over. The report lists it as left out, which is what happens.
- **Links get their own line at the top,** ahead of any percentage: "412 of 430 links between pages work. 18 don't", with up to ten of them named under "links".
- **The percentage stays,** below that line, counted with all of the above. It will be lower than today's for some folders. That is the point.

The [import check](import-check.md) uses the same report, so the public page becomes honest too. Our published scores are worked out again.

## 3. The steps

One thing to do on each screen, with a line of steps at the top.

1. **Where it goes.** **Just me, to try it** (your Private section) or **The team** (top level, or under a page). It says who will see it. This comes first because the server uses it to find what an earlier import brought.
2. **Bring your files.** Drop a ZIP, a folder or files. Beside it: how to get them out of most tools ("look for Export, and choose Markdown and CSV, with files included"), and "Not sure? Check it first, without uploading", which opens `/check/`.
3. **What we found.** Pages, tables and files; how many links work; then what changes and what is left out, the most common first. Each opens to show the files.
4. **Your tables.** Only those with something to decide. "Looks right" accepts the rest at once. The step is skipped when there's nothing to choose.
5. **Moving.** Progress, in pages and rows. "You can close this and come back."
6. **Look it over.** Three to five pages worth opening, chosen for having the most links, tables, or things that changed; then what to fix by hand. Links between tables, formulas and totals are on that list when tables were imported, since a CSV holds only their results.
   - **After a team import:** **Invite people**, for owners and admins.
   - **After a private one:** "Happy with it? Take this one back and import it for the team." The files must be dropped again, as we delete them when an import ends. Moving a private import across, with its records, would need its own design.

**Closing the tab loses nothing once the files are uploaded.** Today the choices for tables are held only in the browser until the import starts, so they will be saved on the server as they are made.

The screens work on a phone, with a keyboard, and with a screen reader, as the rest of the app does.

## 4. Taking an import back

**Take this import back** moves what the import made to the trash. Nothing is deleted for good.

- **Anything changed here stays.** That means a page whose text, title, place, sharing or link was changed, or that has comments; a table with a cell, row, column or view changed or added; and a row with text added to its page. When in doubt it stays.
- **What holds something that stays, stays too:** trashing a page takes everything under it.
- The screen says what stays before asking: "38 pages go to the trash. 2 stay, because someone changed them."
- **It goes to the trash as one,** so restoring its top page brings all of it back.
- **Who:** the person who ran it, and owners and admins, except for a Private import, which only its owner can take back. Each page is checked as if they had put it in the trash themselves.
- **When:** for 30 days, as long as the import's result is kept. Cancelled and failed imports count too; they need it most.
- **Not offered** for an import that updated earlier pages, for one that a later import has updated, or for our own export, which keeps no record of what it made.
- **Importing the same folder again** afterwards makes new pages for what was taken back. The records of pages that stayed are kept, so those aren't made twice.
- **Files still count toward storage,** as everything in the trash does today. The screen says so. The coming plan for emptying the trash is the way to get that space back.

## 5. Moving in parts

Today a page whose file hasn't changed is skipped, so its links are never looked at again. With this part, importing again also mends links:

- a link to a page that came later starts to work;
- pages imported before this change get their links when the same export is imported again.

This touches pages people already use, so it follows strict rules:

- **A link that works is never lost.** Names are looked up among the pages earlier imports brought, too. If the new reading would still lose a working link, the page is left alone.
- **Pages edited here are left alone,** and listed as "Links could be added, but this page was edited here".
- **A title changed here stays.** Today, a page renamed here gets its old name back when an import changes its text. That is a fault in the present importer, and can be fixed before the rest: the title we wrote will be recorded, and only replaced if it's still there.
- **Rows made from pages are looked at too.** Today a folder that became a database is skipped as a whole when its columns haven't changed.

Only imports with the same name are matched, as now.

## Tests

Every file has positive, negative and edge-case suites, and the usual coverage floors hold.

- **Links:** each form above; in headings, lists, quotes, table cells and callouts; in code, where they stay; unclosed, empty, nested and very long brackets; names with dots, slashes, `#`, accents, emoji, and different upper and lower case; two files with one name; an alias two pages claim; a page linking to itself; a link out of the folder.
- **Never damaged:** text using brackets, `==` and `%%` in ordinary ways reads as it did before, over many random texts: comparisons in prose, percentages, web addresses, and links defined elsewhere in the page. The reader stays fast on a file made only of brackets.
- **Honest:** for every construct in the table under "Today", a test fails if it is changed and not reported.
- **Unchanged elsewhere:** what Chat and AI tools write, our own export, and every golden folder without the new forms read exactly as before.
- **Taking back:** nothing changed; each kind of change listed in part 4, one at a time; a page added inside; pressed twice; the person removed from the team half way; a server stopped half way; a cancelled import; restoring from the trash; then importing again.
- **Moving in parts:** a link that starts to work; only part of the folder imported again; a second page with the same name arriving later; a page renamed here; a page edited between the two; a folder that became a database; the same import twice changes nothing.
- **The steps in a real browser,** on a computer and a phone: a messy folder from the first drop to the last screen, the tab closed at each step, and the Back button.
- **Each rule is broken on purpose** once, to see its test fail.
- **Speed:** 5,000 pages with 50,000 links read no more than a tenth slower than today. Mending 5,000 pages at once is measured while someone else types, since each is changed through the page service.

## Order

Four pull requests, each useful alone:

1. **Links and the honest report** (parts 1 and 2). The most valuable, and it improves the public check at once.
2. **Taking an import back** (part 4).
3. **The steps** (part 3). Before building it, watch one person who hasn't seen the app move a real folder of their own, with their permission. Nothing of theirs is kept.
4. **Moving in parts** (part 5). The riskiest change to pages people already have, so it goes alone.

Decision records: 0152 for the first, then one each.

## Left out

- **Linking tables to each other.** In a CSV, a task's project is only text. We could offer to link a column whose cells match another table's titles, but links between tables are stored apart from cells, so importing again, keeping links changed here and Private tables all need their own design. The first teams will show whether they miss it.
- **A note in your inbox** when an import finishes. It needs a new kind of notification; the screen keeps the result.
- **Connecting to another product's account,** or reading any product's own format.
- **Word documents, slides and spreadsheets.** They stay files.
- **Showing one page inside another,** links to one paragraph, highlights and math as things of their own. Each changes the document format, which takes two releases.
- **A list of pages that link here.** Worth its own plan: this one makes the links it would show.
- **Merging a page changed in both places.**
- **Bringing in comments, page history and people** from elsewhere. Markdown doesn't hold them.

## The review

An independent reviewer read the first draft on 2026-12-24 and tried its claims on the real importer. What changed:

- importing part of a folder again could have broken links that worked, and undone names changed here; part 5 now has rules against both, and goes last and alone;
- folders that became databases would have been missed;
- a private trial led nowhere: the way to the team is now said, and asked for at the first step;
- "changed here" is defined for tables, rows, comments and sharing, and cancelled imports can be taken back;
- ordinary prose with `==`, `%%` or brackets could have been changed;
- linking tables, and a note in the inbox, turned out to be larger than they looked and were taken out.

## Questions

Answered 2026-12-24: the product owner took every recommendation.

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | A `[[link]]` whose page isn't in the import? | **Leave the text as written, and list it.** Making an empty page for each would fill a new workspace with blanks |
| 2 | Hidden notes (`%%…%%`)? | **Leave them out, and say so.** Shown as text, they could reveal something private to the team |
| 3 | Take back an import: put its pages in the trash, or delete them? | **The trash.** A mistake can then be undone |
| 4 | Which choice comes first at "Where it goes"? | **Just me, to try it.** A first import is rarely the last, and the team shouldn't see a half-finished one. The cost is dropping the files a second time |
| 5 | Link tables to each other as part of this? | **No, as its own plan** once a first team has moved |
