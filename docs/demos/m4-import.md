# M4 demo: importing a workspace

The M4 demo: a team brings its notes and tables in from open formats and keeps working while it moves. You play **Ivy**, a member who imports, and **Olive**, the owner, in two browser profiles, as in the [M3 demo](m3-databases.md).

## Set up

1. As in the [M2 demo](m2-sync.md#set-up): Postgres, the migrations, PowerSync, the three services, and an owner's invite for Olive. As Olive, invite Ivy as *member* on **Members**.
2. Make the exports:

   ```bash
   cd fixtures/open-formats && zip -r /tmp/studio.zip demo-workspace && cd -
   ```

   ```bash
   cd fixtures/open-formats/markdown && zip -r /tmp/pages.zip callouts footnotes raw-html folder-database && cd -
   ```

## Script

1. **The report first.** As Ivy, choose **Settings → Import**. It asks who the pages are for: choose **The team**, then **Next: your files**. Drop `/tmp/studio.zip`, or pick it, and choose **Upload and read**. The report says what was found, how much carries over exactly, and what changes, in plain sentences; the same report the [import check](import-check.md) shows. Choose **Next: your tables** (or **See how your tables will read**, when none has anything to decide). Under **Projects**, each column shows the type it was read as, a few cells as they will be, and the other readings that fit: choose another for **Budget** and the cells change with it. Each choice is saved: close the tab and open **Import** again, and it's as you left it.
2. **Import it.** Choose **Looks right, start the import**. Progress shows in pages and rows; close the tab and open **Import** again, and it's still there. The last step names a few pages worth opening, and why, and what to put right by hand. Olive sees the pages and the Projects database appear in her sidebar while it runs.
3. **What carries over.** Import `/tmp/pages.zip` the same way. Open **alerts**: GitHub's `> [!NOTE]` and its kin are callouts with their icons. **notes**: footnotes are numbered `[1]`, `[2]` in the text, in the order it refers to them, with a **Notes** list at the end. **page**: HTML inside the Markdown is read as HTML: a `<details>` is a toggle with its Markdown inside, a table keeps its column alignment, an image on the web shows by its address, and the `<script>` the report counts as dropped is nowhere. **Tasks**: a folder of pages with the same front matter is a database, one row per page; `tags: [a, b]` is a multi-select.
4. **Import again.** Edit **Home** in the workspace, as Olive. In the unzipped `demo-workspace`, change a line of `Home.md` and another page, and a cell of `Projects.csv`; zip it again under the same name and import it. The preview says what's unchanged, what will be updated, and that Home was edited here since: it is left as Olive made it, or, if Ivy ticks it, imported beside it as "Home (imported again)". Start: the other page changes in Olive's open window as she watches; the changed cell updates, and a cell Olive changed meanwhile keeps her value.
5. **Take it back.** Import `/tmp/pages.zip` under another name, this time for **Just me, to try it**, and change a word on one of its pages. Under **Import**, choose **Take this import back**: it says how much goes to the trash and names the page that stays. **Move to the trash**, then open **Trash** and restore a page: what went with it is back too. An import tried privately and taken back offers **Import it for the team**.
6. **Speed at size.** `pnpm --filter @workspace/web bench:import` imports 1,000 pages, 200 images and a 10,000-row CSV through the import screen, with another member typing meanwhile, and times a new device's first sync afterwards. To time it on a server, write the same export with `node apps/web/bench/import-export.ts /tmp/handbook.zip`, import it there, and read the job's time from Postgres: `SELECT finished_at - created_at FROM app.import_job ORDER BY created_at DESC LIMIT 1`.
7. **What we promise.** Open the [import check](import-check.md) page: the scores beside a team's result are this build's, over the golden files in `fixtures/open-formats`.

## What it doesn't show

- **Which tests show each item:** [the acceptance list](../design/m4-acceptance.md).
- **What an import may and may not write, and what imported files can do:** the [security page](../security.md#uploads-and-imports).
- **How the fidelity choices were made:** [decision 0064](../decisions/0064-fidelity-and-acceptance.md); the timings are there too.
