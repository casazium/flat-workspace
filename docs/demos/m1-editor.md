# M1 demo: the editor app

The first M1 demo (plan step 5), updated for M2's accounts: an invite link and an emailed code sign you in to a workspace. You create pages and write in them with Markdown shortcuts, and "Saved" appears once Postgres has the edit. Everything runs locally.

## Set up

```bash
docker compose -f spikes/row-sync/docker-compose.yml up -d --wait postgres
pnpm --filter @workspace/db migrate
docker compose -f spikes/row-sync/docker-compose.yml up -d --wait powersync-app
pnpm --filter @workspace/sync dev       # page bodies on :4322
pnpm --filter @workspace/server dev     # API on :4323
pnpm --filter @workspace/web dev        # the app on :4320; /api and /sync are proxied
pnpm --filter @workspace/server admin invite w_demo Demo Studio --role owner
tail -f "$(node -p 'require("os").tmpdir()')/flat-workspace-mail.log"   # sign-in codes, in development
```

Run each service in its own terminal. The `admin invite` command prints an invite link; in development, sign-in codes are written to a file instead of mailed, and the last command shows them as they arrive.

A development database made before migrations existed already has a `page_bodies` schema. Drop it once, or point `DATABASE_URL` at a fresh database.

## Script

1. Open the invite link and enter any email address. Copy the 8-digit code from the mail file, then enter a name and choose **Join**. The workspace opens, and the link's secret is removed from the tab's history. **Sign out** and sign back in with a new code: the same workspace opens.
2. Choose **New** beside Pages, then **New page**, then type a title.
3. In the body, type `# ` and a heading, press Enter, then `- ` and a list item. Try `1. `, `[] `, `> `, ```` ``` ```` and `---`.
4. Watch the status under the title go from **Saving…** to **Saved**.
5. Reload the page. The text is still there, read back from Postgres.
6. Open the same page in a second window: edits appear in both.
7. Use the **+** beside a page to nest a page under it. **Move to trash** hides it with its children, and **Trash** then **Restore** brings them back.

## The editing interface

8. On an empty line, type `/` to open the block menu. Type `tab` and press Enter for a table, then fill it, pressing Tab to move between cells. Try `/callout`, `/toggle`, `/image` (paste an image link), `/card` (a link card) and `/page` (link to another page).
9. Type `@` after a space to mention a person, a page, or a date such as Tomorrow.
10. Hover over a block and drag the handle beside it, or press Cmd-Shift-Up or Cmd-Shift-Down (Ctrl on Windows and Linux) to move it.
11. Check and uncheck a to-do. Open and close a toggle.

## Offline

Offline needs the built app (`pnpm --filter @workspace/web build`, then `pnpm --filter @workspace/web preview` on :4321 in place of `dev`), because the service worker runs only there.

12. Open a page, then turn the network off. In Chrome's developer tools, use Network › Offline. Reload: the workspace and the page open from this device.
13. Type, then turn the network back on. The status goes from "Offline" to "Saved". A second browser shows the edit.

## Acceptance tests

`pnpm --filter @workspace/web e2e` runs the M1 acceptance tests in Chromium and WebKit. It starts all three services on a fresh `flat_e2e` database; Postgres must be running. The tests cover:
- invite sign-in;
- every block type made through the interface, read back after a reload;
- two browsers editing live;
- an offline edit merging with an edit made meanwhile;
- reopening with no network. Chromium only: Playwright's WebKit doesn't run service workers.

CI runs them in the `e2e` job.

First paint on a 5,000-block page is measured by `spikes/editor-bench` (`node src/runner/bin.ts 5 5000 4` against `pnpm preview`). The latest results and the partial-mounting work are in [docs/design/partial-mounting.md](../design/partial-mounting.md#progress-2026-11-26).
