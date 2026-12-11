# Demo: the import check

[The import check](../design/import-check.md) in a browser: a team drops its export and sees what would carry over, with nothing uploaded. About five minutes. [Decision 0059](../decisions/0059-the-check-page.md) records how the page is built and kept private.

## Before you start

On staging it's at <https://staging.nevergoingto.work/check/>. To run it locally instead:

```bash
pnpm install
pnpm --filter @workspace/web dev:check
```

That serves it at <http://localhost:4332/check/>. Development leaves out the page's security policy and service worker, because Vite's dev server injects inline scripts. To see the page exactly as it ships, build it and preview it instead:

```bash
pnpm --filter @workspace/web exec vite build --config check/vite.config.ts
pnpm --filter @workspace/web exec vite preview --config check/vite.config.ts
```

It is then at <http://localhost:4333/check/>. Set `VITE_CONTACT_EMAIL` before building to show the "Send us the report" link.

Zip the in-house demo workspace somewhere outside the repository:

```bash
cd fixtures/open-formats && zip -qr /tmp/demo-workspace.zip demo-workspace && cd -
```

## 1. Nothing leaves the browser (1 minute)

1. Open the page. Open the browser's developer tools on the **Network** tab.
2. Point at the note under the drop zone: the page has no analytics and its security policy blocks every request a script could make.

## 2. Check the demo workspace (2 minutes)

1. Drop `/tmp/demo-workspace.zip` on the page, or use **Choose a ZIP or files**.
2. Expect **86% carries over exactly**, and "Found 4 pages, 1 table and 0 other files". The CLI gives the same figures for the same folder.
3. Walk the groups:
   - **Not carried over:** HTML comments and styles.
   - **Changes a little:** links, headings past level 3, a code block, embedded HTML, footnotes, a missing image, a spreadsheet formula kept as text, and merged table cells.
   - **Carries over exactly:** everything else, with counts.

   Open a change to see the files it occurs in.
4. Point at **How this compares**: the demo's score per format beside ours over the test exports we check every change against.
5. The Network tab shows no requests since the drop, except at most the importer's own script, loaded from our site.

Dropping the unzipped `demo-workspace` folder gives the same report.

## 3. Keep the report (1 minute)

1. **Download the report** saves Markdown with file, table and column names and short excerpts.
2. **Download it without names** leaves all of those out: tables and columns show as "Table 1" and "Column 1".
3. With a contact address set, **Send us the report** opens an email with the subject filled in. The team attaches the file they downloaded.

## 4. If a check takes the tab down (1 minute)

A file too big for the tab can crash it. The page then remembers the file it was reading. To show this without crashing anything:

1. In the developer tools' console, run `sessionStorage.setItem("import-check:checking", "Home.md")`, then reload. (Paths are recorded inside the export, without the one folder the ZIP wraps everything in.)
2. The page says the last check stopped while reading `Home.md`. Choose **Leave it out next time**.
3. Drop the ZIP again. `Home.md` appears under **Not carried over**: "The check stopped on this file last time, so it was skipped this time."

## 5. Offline (optional)

Load the page once, then turn the network off (developer tools: **Network**, then **Offline**) and reload. The page and the check still work: its own service worker keeps them. This needs the built page (staging or `vite preview`), not `dev:check`.
