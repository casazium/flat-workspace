# Onboarding a partner team

For us and for the partner's owner: from an empty server to a team working in its own workspace. About an hour, most of it the import. The [security overview](security-overview.md) is the page to send their reviewers.

## 1. Make the workspace (us)

1. Make the workspace and an owner's invite, then comp it Team for 12 months from today:

   ```bash
   docker compose exec server node apps/server/src/admin/bin.ts invite w_<short-name> "<Team name>" --role owner --days 14 --uses 1
   docker compose exec server node apps/server/src/admin/bin.ts plan w_<short-name> team
   ```

   `--uses 1` matters: without it, anyone the link reaches in those 14 days joins as an owner. `plan … team` comps it for 12 months; `--comped-until YYYY-MM-DD` sets another end. `admin plan w_<short-name>` shows the plan and when the comp ends.
2. Send the invite link to the partner's owner yourself, from your own address: the link is the only way in, and it carries its secret after `#`, so it never reaches a server log.

## 2. The owner joins and invites the team

1. The owner opens the link, signs in with a code sent to their email (or with Google), and joins as owner.
2. In **Settings**, under **Members** (or with **Invite people** in the menu on the workspace's name), the owner makes invite links: **member** for the team, **guest** for people outside it, who see only the pages shared with them. Each link lets one person in and expires after a while; make one per person. Owners and admins can remove members and guests; their open pages close within seconds ([what removing access can't do](../security.md#what-removing-access-cant-do)).
3. Team has no member cap; past 100 members we'll talk about fair use. Guests are never counted.

## 3. Bring their work over

Our importer reads open formats: **Markdown** (with front matter), **CSV** and **HTML**, as files or a ZIP of folders.

1. **Check first, with nothing uploaded:** the [import check](../demos/import-check.md) at `/check/` reads their export in the browser and says what carries over exactly, what changes and what doesn't come over. Nothing leaves their computer. They can send us the report. It reads up to 200 MB and leaves out images and files, so a larger export is only partly checked.
2. **Import:** a member opens **Settings** at the end of the sidebar, chooses **Import**, drops the export, and reads the same report. For each CSV it shows the type each column was read as, with a few cells; they can choose another reading before starting. They choose where it goes and start. It runs on the server, can be left and come back to, and its result links what it made.
3. **Databases:** a CSV becomes a database, one row a line, its columns properties. So does a folder of pages with the same front matter, one row a page. Relations, rollups and formulas don't travel in CSV: they rebuild those in the database afterwards.
4. **Importing again** later (a second export from the same source) updates what changed there and is designed not to overwrite what someone changed here since: the preview says which pages are which.
5. **Limits:** an export is at most 500 MB and 5,000 files. The uploaded export counts against storage only while the import runs; the images and files it brings in count after, as any upload does. Team holds 250 GB. A file taken out of a page counts until it's deleted: after 30 days on no page, and once page history no longer shows it, which on Team can be a year.

## 4. Slack and AI (the owner, when they want them)

- **Slack:** in **Settings**, under **Members**, **Connect Slack**. From then on, unread mentions and replies also come as a Slack message, to everyone whose address is in that Slack, guests included; each person can turn it off in their inbox. **Disconnect** ends it. Ask us first whether Slack is on for the server yet.
- **AI:** in **Settings**, under **AI**, owners and admins turn AI on or off and choose where it runs: our managed AI, billed at cost plus 10% on the invoice once they pay (free up to our limit while comped), their own Anthropic or OpenAI key, or a server of their own. Members are always told which. Caps per workspace and per person are set there too.
- **AI tools (MCP):** off until an owner or admin ticks **Let members connect their own AI tools**, in **Settings** under **AI**. Then members can use **Connected AI tools**, also in Settings, to connect AI tools that support MCP, or connect by signing in from the tool. A tool acts as its person, with their access. Unticking it stops every tool at once.

## 5. What's comped, and after

- **Team, free for 12 months** from the day the workspace is made, with every Team limit: no member cap (fair use to 100), 250 GB, a year of page history.
- **Two weeks before the comp ends,** owners get an email. On the day, the workspace moves to Free unless an owner has bought a plan: no pages, files or members are removed, but Free allows 3 members (nobody is removed; nobody new can join above it), 2 GB of files (no new uploads above it) and 7 days of history (versions older than that are kept 90 more days, with a notice, then deleted). Managed AI stops on Free; their own key still works.
- **Buying:** an owner opens **Settings**, chooses **Billing**, then a plan, and pays on Stripe's page. They can buy any time during the comp; the comp ends when they do. Changing or cancelling is on Stripe's page too.

## 6. Leaving

- **Taking everything out:** an owner or admin opens **Settings**, chooses **Export**, then **Export workspace**. It makes one ZIP of ordinary files: pages as Markdown, databases as CSV and YAML, with the comments and files. It runs on the server, can be left and come back to, and stays ready to download for a day. Each person can make three a day.
- **What it holds:** what the person exporting can open, their own Private pages included. It leaves out other people's Private pages, the trash, page history and settings. Members can export only their own Private pages, so each person who wants theirs exports them.
- **Bringing it back:** **Import**, in **Settings**, reads the ZIP into any workspace here, databases with their relations, formulas and views included. Comments come back under the importer's name, each starting with its author's.
- **Deleting pages:** what's in **Trash** stays until someone chooses **Delete for good** or **Empty trash**, which can't be undone, by us either. Owners and admins can do that to the workspace's pages, and everyone to their own Private ones.
- **Deleting the workspace:** an owner deletes the workspace in **Settings**, under **General**, after typing its name. Everyone loses it at once. It's purged about 30 days later (longer while billing is settled), and backups holding it expire within about 35 days after that. Copies already sent by email or Slack, kept on people's devices, or held by our providers (such as our mail provider) aren't covered. Each person can delete their own account in **Settings**, under **This device**; it asks for a new sign-in code first unless they signed in within the last 10 minutes.

## Who to talk to

- **Anything about Decklepad:** support@decklepad.com.
- **A security problem:** security@decklepad.com. We aim to reply within 2 business days ([the security overview](security-overview.md)).
