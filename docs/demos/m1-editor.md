# M1 demo: sign in and write a page

The first M1 demo (plan step 5): an invite link signs you in to a workspace. You create pages and write in them with Markdown shortcuts, and "Saved" appears once Postgres has the edit. Everything runs locally.

## Set up

```bash
docker compose -f spikes/row-sync/docker-compose.yml up -d --wait
pnpm --filter @workspace/sync dev       # page bodies on :4322
pnpm --filter @workspace/server dev     # API on :4323
pnpm --filter @workspace/web dev        # the app on :4320; /api and /sync are proxied
PUBLIC_URL=http://localhost:4320 pnpm --filter @workspace/server admin invite w_demo Demo Studio
```

Run each service in its own terminal. The last command prints an invite link.

A development database made before migrations existed already has a `page_bodies` schema. Drop it once, or point `DATABASE_URL` at a fresh database.

## Script

1. Open the invite link, enter a name, and choose **Join**. The workspace opens, and the link's secret is removed from the tab's history.
2. Choose **+ New page**, then type a title.
3. In the body, type `# ` and a heading, press Enter, then `- ` and a list item. Try `1. `, `[] `, `> `, ```` ``` ```` and `---`.
4. Watch the status under the title go from **Saving…** to **Saved**.
5. Reload the page. The text is still there, read back from Postgres.
6. Open the same page in a second window: edits appear in both.
7. Use the **+** beside a page to nest a page under it. **Move to trash** hides it with its children, and **Trash** then **Restore** brings them back.
