# Security: who sees what, and what removing access does

This page is for workspace owners and the people who review our product for them. It says what the workspace shows to whom, and what happens on people's devices when access is taken away, including what we can't take back. The rules are enforced on our servers. The app only shows what the server has already decided.

## Who sees what

| Role | Sees | Can change |
| --- | --- | --- |
| Owner, admin | Every page outside other people's Private sections; everyone in the workspace; the workspace's read-only links | Everything they see; members, roles and invites; links for the whole workspace |
| Member | Every page outside other people's Private sections; everyone in the workspace | Pages they see; links to pages they can edit |
| Guest | Only the pages shared with them and the pages inside those; the workspace's owners, admins and members, never other guests | Shared pages at the level of the share: view, comment or edit. Everyone who can read a page reads its comments; someone with only a read-only link doesn't |
| Anyone with a read-only link | The linked page and the pages inside it, read-only | Nothing |

- **Every member sees every page outside Private sections.** There are no team-only areas yet. Put a page in your **Private** section to keep it to yourself.
- **Private means private from owners and admins too.** Nobody else in the workspace receives a Private page: not in the sidebar, not by its address, and not by sharing it, since Private pages can't be shared or linked. Moving a shared page into Private stops its shares. This is within the workspace: as the operator, we can technically reach what's stored on the server and in backups, and the search copy of Private text is kept there too (below); we access it only as needed to run, secure and support the service, or when the law requires.
- **Guests don't see other guests:** not in the member list, and not on a page, where two guests with the same shared page open never see each other's name or cursor.
- **Guests can't make top-level pages**, and can't see the rest of the workspace by guessing a page's address: the server gives away nothing of a page that isn't shared with them, not even its title. The only exception is the fixed codes for databases, below.
- **Databases follow the same rules as pages.** A database outside Private sections reaches every member, with its rows, properties, formulas and views. In a Private section it reaches nobody else, and no database outside can link to its rows. Shared with a guest, a database reaches them whole, at the share's level: its rows, its properties, the text of its formulas and its views.
- **A guest gets no rows of a database that isn't shared with them, even through one that is.** A relation's links to it never reach them, and a rollup over it reads none of its rows, as if it had none. Results that only the whole workspace can decide come from our servers as fixed codes, with no names or values. They are: a formula that refers back to itself through databases the guest can't see, one that reads too many layers of other formulas, a piece that was deleted, and whether a rollup's target holds dates. A guest may learn that one of these exists beyond what they can see.
- **Images and files on a page go with the page.** Whoever can read the page can open them, a link's viewer included; only people who can edit it can add them. The server checks access each time a file is opened, and answers the same way for a file that doesn't exist and one you may not see. Files people upload are served so they can't run as our site: only PNG, JPEG, GIF and WebP images are shown in the page, and everything else, SVG and HTML included, is only downloaded.
- **Imports write as the member who imports.** Only members can import, and only where they can add pages. Every batch goes through the same access checks as their own edits, so an import stops when they lose access or someone cancels it. The uploaded export is kept only while the import runs, counted against the workspace's storage, and deleted when it ends. The member who started an import, and the workspace's owners and admins, can see it, and can move what it made to the trash for 30 days, as far as they could trash those pages themselves; only its owner can take back an import into Private pages. Nobody else can tell it exists. Importing an export again is designed not to overwrite what someone changed in the workspace since: a page edited since is left as it is, and so is a cell changed since. Pages it does update are changed through the same connection an editor uses, as the member importing, with a pass that opens only that page.
- **An export from this product imports as a copy, by the member who imports it** ([decision 0119](decisions/0119-importing-a-workspace-export.md)). Everything in it gets new ids, so it can't name or change anything already in the workspace. Its Private pages go into the importer's own Private section, and a relation that would link a Private page with a workspace one is left out. Its comments are written by the importer's account, each starting with the name the archive gives its author, so an archive can't make a comment come from anyone else's account; the name in that line is only the archive's word. The import tells nobody: its comments make no notifications, and mentions in its pages notify nobody, as for any import. A person it names stays a person only if they're a member here; anyone else is their name, as text.
- **An export holds only what the person asking could open** ([decision 0120](decisions/0120-exporting-a-workspace.md)). Owners and admins can export the workspace: its pages and their own Private pages, never anyone else's. Members can export only their own Private pages, and guests nothing. It leaves out the trash, page history, sharing, email addresses, and every account, session, key and token. Only the person who asked can download it, for 24 hours, and their role is checked again at each download; if they're removed or demoted, it's deleted within a minute. Exports are never backed up. An export is the workspace as it was: a page made Private or deleted afterwards stays in the file until it's deleted, and in any copy already downloaded. The operator can make the export a person would get, under the same rules; that is recorded.
- **A page's history goes with editing it.** Everyone who can edit a page can read its old versions, kept as long as the workspace's plan allows (7 days on Free, 30 on Starter, a year on Team and Business, and nothing deleted for 90 days after that gets shorter; [decision 0088](decisions/0088-plans-and-limits.md)), and put one back. People who can only view or comment, and a link's viewers, get none of it. So text taken out of a page can still be read by its editors until its versions expire, including people given edit access later, and everyone in the workspace once a Private page is moved out of Private. To leave text behind for good, copy what you want to keep into a new page. Deleting a page deletes its versions. A change made through chat or a connected AI tool is a version of its own, saying how it was made and, for a tool, its name ([decision 0081](decisions/0081-agent-edits.md)).
- **Read-only links** need no account, and show a page's text only, never a database's rows. A viewer sees the page live but sees nobody's presence, and nobody sees theirs. Links can be revoked one by one, or turned off for the whole workspace by an owner or admin. A link lasts as long as its maker's membership: when they leave, are removed or become a guest, their links stop working, unless the owner or admin removing them chooses to keep them.
- **Favorites are each person's own.** Nobody else sees what someone starred, owners and admins included. A star is deleted when its person loses the page.
- **Search finds only what you can read.** The server checks access as each search runs, by the same rules as opening the page: a page in someone else's Private section, or one you've lost access to, is never found, not even its title ([decision 0073](decisions/0073-search.md)). To search every word, the server keeps a second copy of each page's text, Private pages included, in the same database and its backups. It's deleted with the page, and text taken out of a page usually leaves it within seconds. Offline, the app searches only the titles already on the device. The pages you opened last are remembered on the device, and deleted with the rest of its copies when you sign out.
- **Templates are ours, and write as the member who uses one.** The ten starter templates are written by us and hold nothing from any workspace. Only members can use them, and a copy goes only where they could have made the page themselves, through the same checks as their own edits ([decision 0075](decisions/0075-templates.md)).
- **AI and connected tools act only as their person.** Members can use AI and make tokens for AI tools; guests can do neither. Whatever AI or a tool reads or changes goes through the same checks as the person's own clicks, with their access at that moment. See [AI](#ai-what-is-sent-where-and-what-is-kept) and [tokens and MCP](#api-tokens-and-the-mcp-server) below.

## Who may read and change what, column by column

The table above says who sees what. These two say which columns of each table reach whom, and which columns each table's writes may set ([M7 PR 6d](design/m7-6d-offline-and-inputs.md); ASVS V8.1.2). A test (`apps/server/src/upload/fields.test.ts`) compares them with [the sync rules](../powersync/sync-config.yaml) and the upload endpoint: a column synced that isn't listed here fails the build, and so does a column the page, link, database or comment writes accept that isn't listed (the database and comment tables are checked as two groups, not one by one). The written columns of `page_share`, `workspace_member`, `workspace`, `notification`, `notification_setting` and `favorite` are kept here by hand.

**Read: what reaches a device.** Rows reach a device only through the sync rules, and only the columns listed: a column added to the database isn't synced until it's named there. "Members" means owners, admins and members; nobody receives another person's Private pages or their rows. Nothing from the `auth` schema (sessions, codes, OAuth tokens, API tokens) is synced.

<!-- synced-columns: checked by apps/server/src/upload/fields.test.ts -->
| Table | Columns | Who receives a row |
| --- | --- | --- |
| `workspace` | `id`, `name`, `links_enabled`, `slack_team` | Everyone in the workspace, guests included |
| `workspace_member` | `id`, `workspace_id`, `user_id`, `role` | Members: everyone's. Guests: owners', admins' and members', and their own, never other guests' |
| `profile` | `id`, `name` | As `workspace_member`; never an email address |
| `legacy_member` | `id`, `workspace_id`, `name`, `account_id` | Everyone in the workspace |
| `page` | `id`, `workspace_id`, `parent_id`, `scope`, `kind`, `title`, `icon`, `sort_key`, `trashed_at`, `created_by` | Members: pages outside Private sections. The owner: their Private pages. Guests: the rows of databases shared with them |
| `guest_page` | `id`, `user_id`, `page_id`, `workspace_id`, `level`, `kind`, `title`, `icon`, `parent_id`, `sort_key`, `trashed_at` | The guest it was shared with, alone |
| `page_share` | `id`, `page_id`, `user_id`, `level` | Members |
| `page_link` | `id`, `page_id`, `workspace_id`, `created_by`, `created_at`, `revoked_at`, `last_viewed_at` | Members; never the token's hash |
| `database_property` | `id`, `database_id`, `workspace_id`, `position`, `property` | As the database's page: members, the Private owner, guests it's shared with |
| `formula_definition` | `id`, `database_id`, `workspace_id`, `language_version`, `source`, `rev`, `disabled`, `updated_by`, `updated_at` | As `database_property` |
| `database_view` | `id`, `database_id`, `workspace_id`, `position`, `view` | As `database_property` |
| `row_values` | `id`, `database_id`, `workspace_id`, `cells`, `unconverted` | As `database_property` |
| `relation_edge` | `id`, `database_id`, `workspace_id`, `property_id`, `from_row`, `to_row` | As `database_property`; a guest only when they can read both databases |
| `property_conflicts` | `id`, `workspace_id`, `property_id`, `source`, `language_version`, `base_rev`, `created_at` | Its author alone, while they can read the database |
| `formula_graph_status` | `id`, `database_id`, `state`, `effective_version`, `date_target` | Guests of the database: fixed codes, no names or values |
| `comment_thread` | `id`, `page_id`, `workspace_id`, `block_id`, `anchor_start`, `anchor_end`, `quote`, `resolved_at`, `resolved_by`, `created_by`, `created_at` | Everyone who can read the page |
| `comment` | `id`, `thread_id`, `page_id`, `workspace_id`, `author_id`, `body`, `edited_at`, `created_at` | Everyone who can read the page |
| `notification` | `id`, `workspace_id`, `page_id`, `kind`, `thread_id`, `block_id`, `actor_id`, `excerpt`, `created_at`, `read_at` | The person told, alone |
| `notification_setting` | `id`, `workspace_id`, `email`, `slack` | Its person alone |
| `favorite` | `id`, `workspace_id`, `page_id`, `sort_key` | Its person alone |
<!-- /synced-columns -->

**Write: what a device may change.** Every write goes through the upload endpoint ([`apps/server/src/upload`](../apps/server/src/upload/)), which takes only these tables and columns. Ids and the columns that restate them must match the row; anything else is refused with the column's name. Who may make each change is decided by [`packages/access`](../packages/access/src/changes.ts) against the server's own rows, never the device's.

<!-- written-columns: checked by apps/server/src/upload/fields.test.ts -->
| Table | Columns a write may set | Who may write |
| --- | --- | --- |
| `page` | `workspace_id`, `parent_id`, `scope`, `title`, `icon`, `sort_key`, `trashed_at`, `kind` | Anyone who can edit the page; top-level and Private pages, members only. A page is never deleted for good this way: see [the trash](#deleting-for-good) |
| `guest_page` | `workspace_id`, `parent_id`, `scope`, `title`, `icon`, `sort_key`, `trashed_at`, `kind`, as for a page (the person, page and level are the server's, and ignored) | The guest, on pages shared with them to edit |
| `page_share` | `level` | Members who can edit the page, outside Private; not a row alone |
| `workspace_member` | `role` (and removal) | Owners and admins; only owners change owners, and a workspace keeps one ([the role rules](../packages/access/src/roles.ts)). Anyone may leave. People join only by invite |
| `page_link` | `page_id`, `workspace_id`, `token_hash`, `created_by`, `created_at`, `revoked_at` (afterwards only the revocation) | Members who can edit the page, while links are on; owners and admins revoke any |
| `workspace` | `links_enabled`, `name` | Owners and admins |
| `database_property` | `database_id`, `position`, `property` | Anyone who can edit the database |
| `formula_definition` | `database_id`, `language_version`, `source`, `rev` | Anyone who can edit the database |
| `database_view` | `database_id`, `position`, `view` | Anyone who can edit the database |
| `row_values` | `database_id`, `cells`, `unconverted` | Anyone who can edit the database |
| `relation_edge` | `database_id`, `property_id`, `from_row`, `to_row` | Anyone who can edit the first row, linking to a row they can read |
| `property_conflicts` | none (dismissing deletes the author's own) | Its author |
| `comment_thread` | `page_id`, `block_id`, `anchor_start`, `anchor_end`, `quote`, `resolved_at` | Anyone who can comment on the page |
| `comment` | `thread_id`, `body` | Anyone who can comment on the page; editing, the author; deleting, the author or, on workspace pages, owners and admins |
| `notification` | `read_at` | The person told |
| `notification_setting` | `email`, `slack` | Its person |
| `favorite` | `sort_key` | Its person, on pages they can read |
<!-- /written-columns -->

**Outside the sync rules**, people and tools read and write through routes that check access as each request runs, with the same rules:

- **A read-only link's viewer** gets the linked page's body and its files, and nothing else: no rows, no presence, no comments, no history ([`apps/server/src/links.ts`](../apps/server/src/links.ts), apps/sync's link connections).
- **API tokens and MCP clients** read and change what their person could, no more, and only at the token's level: read, write, or the trash too ([`apps/server/src/mcp`](../apps/server/src/mcp/); [below](#api-tokens-and-the-mcp-server)). A guest can't make one.
- **AI chat and inline AI** read only pages their person can read, and propose changes their person then applies ([`apps/server/src/ai`](../apps/server/src/ai/)).
- **Page history** goes to people who can edit the page ([`apps/server/src/history.ts`](../apps/server/src/history.ts)).
- **Members, invites, billing, Slack and settings** have their own routes, each checking the role shown in the table at the top. An invite works only while the person who made it could still make it: removed, made a member or guest, or an owner made an admin (for an invite to be an owner), and it stops; deleting their account revokes it.

These last rows are written by hand: the test can't check them.

## Input rules

What each input a person or client sends may hold, where that is checked, and what happens past a limit (ASVS 5.0
V2.1.1; [M7 PR 6d](design/m7-6d-offline-and-inputs.md)). Every limit here is one the code enforces; links are to the file that enforces it. "Units" are UTF-16 code
units (JavaScript's `length`); "characters" in a Fastify schema are code points, because Ajv counts `maxLength` that way.

### General rules

- **JSON only.** The API parses `application/json` and nothing else; `text/plain` is removed so a cross-site form
  can't post to it ([app.ts](../apps/server/src/app.ts)). Other types get 415. The exceptions, each in its own
  scope: file uploads and import pieces take `application/octet-stream` only
  ([app.ts](../apps/server/src/app.ts), [imports/routes.ts](../apps/server/src/imports/routes.ts));
  `/api/oauth/token` takes form encoding only, refusing a repeated parameter
  ([oauth/route.ts](../apps/server/src/oauth/route.ts)); the unsubscribe link accepts any type up to 4 KiB and
  never reads it ([unsubscribe.ts](../apps/server/src/unsubscribe.ts)); the Stripe webhook keeps its JSON body as
  raw bytes for the signature check ([stripe/webhook.ts](../apps/server/src/stripe/webhook.ts)).
- **Body size.** 64 KiB unless a route sets its own ([app.ts](../apps/server/src/app.ts)); larger routes are listed
  below. Over the limit: 413.
- **Schemas are strict.** Routes with a schema refuse unknown fields (`additionalProperties: false`) and convert no
  types: `"123"` is not `123` ([app.ts](../apps/server/src/app.ts)). A failed schema check is a 400. Our own
  `RangeError`s are 400 too ([app.ts](../apps/server/src/app.ts)).
- **Ids.** Upload row ids, install ids and op ids match `^[A-Za-z0-9_:.-]{1,200}$`
  ([upload/parse.ts](../apps/server/src/upload/parse.ts)). The `x-workspace-id` header is 1 to 200 printable ASCII
  characters ([invites.ts](../apps/server/src/invites.ts), checked at [app.ts](../apps/server/src/app.ts)).
  Server-made ids have fixed shapes, checked before any lookup: attachments `a_` + 16–64
  ([attachments.ts](../apps/server/src/attachments/attachments.ts)), import jobs `j_` + 16–64
  ([imports/raw.ts](../apps/server/src/imports/raw.ts)), versions a UUID
  ([history.ts](../apps/server/src/history.ts)), invite and link secrets 43 base64url characters
  ([secrets.ts](../apps/server/src/secrets.ts)). Property ids are `p_` + 22–61
  ([schema/index.ts](../packages/schema/src/index.ts)).
- **Unicode.** Free text that is stored is checked with `isWellFormed()` (no lone surrogates): titles, icons, sort keys,
  comment text, cell text, property names, page-body text, import paths, display names. Names others see also refuse
  control and invisible characters (below).
- **Proxy header.** The client-address header must be one IP address with no zone id, else 400; production refuses a
  request without it ([app.ts](../apps/server/src/app.ts)).

### Page bodies (apps/sync)

| Input | Structure and limits | Enforced | Past the limit |
|---|---|---|---|
| WebSocket message | At most the update limit + 64 KiB | [sync/server.ts](../apps/sync/src/server.ts) | Connection closed by the WebSocket layer |
| Yjs update | At most 8 MiB; must decode; must not depend on history the server lacks | [gate.ts](../apps/sync/src/gate.ts), [gate.ts](../apps/sync/src/gate.ts) | Closed with 4422 (refused) or 4409 (resync) |
| Document after the update | Our schema only (`doc` of blocks: paragraph, heading, lists, todo, toggle, quote, code, callout, divider, image, file, table, pageLink, linkCard; marks bold, italic, underline, strike, inlineCode, link) | [editor/schema.ts](../packages/editor/src/schema.ts), checked by [gate.ts](../apps/sync/src/gate.ts) and [validate.ts](../packages/editor/src/validate.ts) | 4422; nothing is applied |
| Nesting | At most 100 levels below `doc`, checked before recursion | [validate.ts](../packages/editor/src/validate.ts), [gate.ts](../apps/sync/src/gate.ts) | 4422 |
| Attributes | One value each; heading level 1–3; list start 1–1,000,000; todo `checked` boolean; table cell `header` boolean, `align` left/center/right/null; ids non-blank and unique on the page; tables rectangular; image has an attachment id or an http(s) URL; file needs attachment id and name; mention kind user/page/date with a target | [validate.ts](../packages/editor/src/validate.ts), [schema.ts](../packages/editor/src/schema.ts) | 4422 |
| URLs (link marks, link cards, web images) | http, https or mailto (images http/https); no credentials, control, whitespace or invisible characters, or backslashes | [editor/url.ts](../packages/editor/src/url.ts) | 4422 |
| Text | Well-formed UTF-16; no marks on mentions or line breaks | [validate.ts](../packages/editor/src/validate.ts), [validate.ts](../packages/editor/src/validate.ts) | 4422 |
| View-only connection | No changes at all | [sync/server.ts](../apps/sync/src/server.ts) | 4422 |
| Page size | At most 32 MiB encoded, counted high for what each update adds; deletions past it only a little further; imported bodies too ([decision 0114](decisions/0114-page-size-and-write-rate.md)) | [gate.ts](../apps/sync/src/gate.ts), [body.ts](../apps/sync/src/body.ts) | Closed with 4413 (full), counted as a tenth of a refusal |
| Write rate | Per person per page: 3,000 updates or 16 MiB a minute, an agent's changes counted, with the page they keep, against a budget of its own (64 MiB); restores 10 a minute per person per page (decision 0114) | [sync/server.ts](../apps/sync/src/server.ts) | All their connections closed with 4429, kept out for 1 minute; the device keeps its edits |
| Repeated refusals | 3 refused updates a minute (resyncs weigh 1/10) | [sync/server.ts](../apps/sync/src/server.ts) | Blocked from the page for 5 minutes |
| Presence | A connection may publish only its own client's state; the `user` field is replaced with the token's identity; link viewers publish nothing | [sync/server.ts](../apps/sync/src/server.ts) | Other clients' entries dropped |
| Plain HTTP request | Not a WebSocket upgrade | [sync/server.ts](../apps/sync/src/server.ts) | 400, fixed text |

### Row writes (`POST /api/sync/upload`)

A malformed request is a 400. A well-formed one is a 200 with one result per operation; a refused operation is
`rejected:invalid`, `rejected:too_large` and so on, and leaves nothing behind
([upload/apply.ts](../apps/server/src/upload/apply.ts)).

| Input | Structure and limits | Enforced | Past the limit |
|---|---|---|---|
| Body | At most 1,000,000 bytes; `{ installId, ops }`, nothing else | [parse.ts](../apps/server/src/upload/parse.ts), [app.ts](../apps/server/src/app.ts) | 413 / 400 |
| `ops` | 1 to 1,000; each `{ op: PUT\|PATCH\|DELETE, table, id, data, metadata }`; known tables only; op ids unique | [parse.ts](../apps/server/src/upload/parse.ts), [parse.ts](../apps/server/src/upload/parse.ts) | 400 |
| `metadata` | JSON text: `opId`, `createdAt` (ms, non-negative safe integer); `keepLinks` ≤ 1,000 distinct ids; `props` 1–200 distinct ids (edits of cells and views only: the cells, or the parts of the view, that changed); `baseRev`/`afterOpId` (formula edits only) | [parse.ts](../apps/server/src/upload/parse.ts), [parse.ts](../apps/server/src/upload/parse.ts), [parse.ts](../apps/server/src/upload/parse.ts) | 400 |
| Client clock | `createdAt` at most 5 minutes ahead; older than 30 days is expired | [apply.ts](../apps/server/src/upload/apply.ts), [apply.ts](../apps/server/src/upload/apply.ts) | `rejected:clock` / `expired` |
| Columns | Each table takes only its own writable columns; server-set columns sent back are ignored or must match | [changes.ts](../apps/server/src/upload/changes.ts), [comments.ts](../apps/server/src/upload/comments.ts), [databases.ts](../apps/server/src/upload/databases.ts) | `rejected:invalid` |

**Pages** ([upload/changes.ts](../apps/server/src/upload/changes.ts)):

| Input | Structure and limits | Enforced | Past the limit |
|---|---|---|---|
| Title | Text ≤ 2,000 units, well-formed; null is "" | [changes.ts](../apps/server/src/upload/changes.ts) | `rejected:invalid` |
| Icon | 1–64 units, well-formed, or null | [changes.ts](../apps/server/src/upload/changes.ts) | `rejected:invalid` |
| Sort key | 1–200 units, well-formed | [changes.ts](../apps/server/src/upload/changes.ts) | `rejected:invalid` |
| Parent, workspace id | No whitespace, 1–200 | [changes.ts](../apps/server/src/upload/changes.ts) | `rejected:invalid` |
| Kind, scope | `page`/`database`/`row`, fixed at creation; `workspace`/`private` (guests: workspace only) | [changes.ts](../apps/server/src/upload/changes.ts), [changes.ts](../apps/server/src/upload/changes.ts) | `rejected:invalid` / `forbidden` |
| Share level, role | `view`/`comment`/`edit`; owner/admin/member/guest | [changes.ts](../apps/server/src/upload/changes.ts), [changes.ts](../apps/server/src/upload/changes.ts) | `rejected:invalid` |
| Read-only link | New: `token_hash` 64 lowercase hex; later only `revoked_at` | [changes.ts](../apps/server/src/upload/changes.ts), [changes.ts](../apps/server/src/upload/changes.ts) | `rejected:invalid` |
| Workspace | `links_enabled` true/false/0/1; `name` 1 to 200 visible characters; nothing else | [changes.ts](../apps/server/src/upload/changes.ts) | `rejected:invalid` |
| Caps | ≤ 500 workspaces a person; guest table ≤ 20,000 rows a change, 10,000 pages, 200 databases and 1,000 relations between databases a guest | [access/roles.ts](../packages/access/src/roles.ts), [access/guest.ts](../packages/access/src/guest.ts) | `rejected:too_large` |

**Databases** ([upload/databases.ts](../apps/server/src/upload/databases.ts),
[schema/index.ts](../packages/schema/src/index.ts), [schema/cells.ts](../packages/schema/src/cells.ts)):

| Input | Structure and limits | Enforced | Past the limit |
|---|---|---|---|
| Property | Zod `Property`: a type from the list, its id equal to the row's; name 1–256 units, NFC, trimmed, well-formed, no controls or invisible characters, something visible; select option ids unique | [databases.ts](../apps/server/src/upload/databases.ts), [names.ts](../packages/schema/src/names.ts) | `rejected:invalid` |
| Properties, rows, views | ≤ 200 live properties, 50,000 rows, 50 views a database | [databases.ts](../apps/server/src/upload/databases.ts), [parse.ts](../apps/server/src/upload/parse.ts), [apply.ts](../apps/server/src/upload/apply.ts) | `rejected:too_large` |
| Position | 1–200 units, well-formed | [databases.ts](../apps/server/src/upload/databases.ts) | `rejected:invalid` |
| Formula source | Stored form ≤ 40,000 units; language version known; must parse: ≤ 150,000 raw units, 16,384 source units, 4,096 tokens, 256 references, nesting 128, 255 arguments; references by id to this database's properties | [schema/index.ts](../packages/schema/src/index.ts), [formula/limits.ts](../packages/formula/src/limits.ts), [formula/forms.ts](../packages/formula/src/forms.ts), [databases.ts](../apps/server/src/upload/databases.ts) | `rejected:invalid` |
| Formula `rev` | Assigned by the server; a PUT may send only 0 | [databases.ts](../apps/server/src/upload/databases.ts) | `rejected:invalid` |
| View | Table or board; ≤ 50 filters, 20 sorts, 200 hidden properties; every property named must exist; a board groups by a select | [schema/index.ts](../packages/schema/src/index.ts), [databases.ts](../apps/server/src/upload/databases.ts) | `rejected:invalid` |
| Cells | Object of property id → value; only writable types. Text ≤ 10,000 units, well-formed; number finite; checkbox boolean; date `YYYY-MM-DD[THH:MM[:SS[.fff]]±zone]`; URL ≤ 2,000, http/https/mailto; person a current member; select an option id; multi-select 1+ distinct option ids | [cells.ts](../packages/schema/src/cells.ts), [cells.ts](../packages/schema/src/cells.ts), [databases.ts](../apps/server/src/upload/databases.ts) | `rejected:invalid` |
| Relation edge | Two rows; the property's database and target; target not trashed; not already linked; never patched | [databases.ts](../apps/server/src/upload/databases.ts) | `rejected:invalid` / `not_found` |

**Comments, favorites, notifications:**

| Input | Structure and limits | Enforced | Past the limit |
|---|---|---|---|
| Thread | Block id 1–64 units; anchors both or neither, each 1–1,024; quote ≤ 500; all well-formed; starts open | [comments.ts](../apps/server/src/upload/comments.ts), [comments.ts](../apps/server/src/upload/comments.ts) | `rejected:invalid` |
| Comment body | JSON of the comment schema (paragraphs of text, marks, mentions, line breaks); depth ≤ 100; ≤ 200 paragraphs, ≤ 10,000 characters; not blank; same URL and text rules as pages | [editor/comment.ts](../packages/editor/src/comment.ts), [editor/comment.ts](../packages/editor/src/comment.ts) | `rejected:invalid` |
| Counts | ≤ 2,000 threads a page, 500 comments a thread | [comments.ts](../apps/server/src/upload/comments.ts) | `rejected:too_large` |
| Favorite | Sort key of 1–200 sort-key digits; ≤ 100 a workspace; one's own only | [favorites.ts](../apps/server/src/upload/favorites.ts), [schema/order.ts](../packages/schema/src/order.ts) | `rejected:invalid` / `too_large` |
| Notification | PATCH of `read_at` only; time is the server's | [notifications.ts](../apps/server/src/upload/notifications.ts) | `rejected:invalid` |
| Notification setting | `email`/`slack` 0 or 1; own row in a workspace one is in | [notifications.ts](../apps/server/src/upload/notifications.ts) | `rejected:invalid` / `forbidden` |

### Uploads and imports

| Input | Structure and limits | Enforced | Past the limit |
|---|---|---|---|
| Attachment | Raw bytes ≤ 25 MiB (checked on the declared length and while streaming); query `page` 1–200, `name` ≤ 1,000 | [attachments.ts](../apps/server/src/attachments/attachments.ts), [app.ts](../apps/server/src/app.ts), [attachments/files.ts](../apps/server/src/attachments/files.ts) | 413 |
| Attachment kind | From the first bytes, never the name or declared type: PNG, JPEG, GIF, WebP are images; all else is a download | [kind.ts](../apps/server/src/attachments/kind.ts) | Served as `application/octet-stream` |
| Attachment name | Last path part, NFC, no control/format/separator characters, trimmed, cut to 255 units; an image gets its type's extension | [kind.ts](../apps/server/src/attachments/kind.ts), [kind.ts](../apps/server/src/attachments/kind.ts) | Cut or renamed, not refused |
| Storage | Plan quota (Free 2 GiB), counting open imports | [attachments.ts](../apps/server/src/attachments/attachments.ts) | 413 |
| Malware scan | Every upload and import scanned; 4 at once on a server, 2 a person | [attachments.ts](../apps/server/src/attachments/attachments.ts), [scan/scanning.ts](../apps/server/src/scan/scanning.ts) | 422 malware, 503 scanner down, 429 busy |
| New import | `destination` page/top/private; `parentId` 1–200; `sourceKey` 1–300 | [imports/routes.ts](../apps/server/src/imports/routes.ts), [imports/jobs.ts](../apps/server/src/imports/jobs.ts) | 400 |
| Import piece | ≤ 8 MiB of bytes; query `path` 1–1,024 well-formed, `offset` and `size` digit strings ≤ 15 digits, offset ≤ size; one piece of a file at a time | [imports/jobs.ts](../apps/server/src/imports/jobs.ts), [imports/routes.ts](../apps/server/src/imports/routes.ts), [imports/jobs.ts](../apps/server/src/imports/jobs.ts) | 413 / 400 / 409 |
| Import as a whole | ≤ 5,000 files and 500 MiB; plan quota | [import/limits.ts](../packages/import/src/limits.ts), [imports/jobs.ts](../apps/server/src/imports/jobs.ts) | 413 |
| Export from this product | Recognised by `workspace.yaml` (≤ 1 MiB, no YAML aliases); ≤ 20,000 pages and 200,000 rows; a body ≤ 32 MiB; a text file ≤ 64 MiB, edited Markdown ≤ 256 MiB together; every hash checked; ids, people and formulas checked against the archive's own map | [ours/open.ts](../packages/import/src/ours/open.ts), [ours/read.ts](../packages/import/src/ours/read.ts), [ours/remap.ts](../packages/import/src/ours/remap.ts) | The import fails and says why; an unknown reference becomes text, noted |
| Comments in an import | ≤ 2,000 threads a page, 500 comments a thread, oldest first; each reply's author line within the comment limits; anchors encoded again from offsets in the new body | [imports/ours.ts](../apps/server/src/imports/ours.ts), [imports/write.ts](../apps/server/src/imports/write.ts) | Left out or cut, named in the result; a range that no longer resolves is on its whole block |
| Import start | `databases` object of choices for this import's tables; `beside` ≤ 10,000 paths, each a page changed on both sides | [imports/routes.ts](../apps/server/src/imports/routes.ts), [imports/jobs.ts](../apps/server/src/imports/jobs.ts) | 400 |
| Files inside an import | Path ≤ 1,024 units and 64 segments; ≤ 20,000 folders; Markdown ≤ 1 MiB, HTML ≤ 10 MiB, CSV ≤ 50 MiB; CSV ≤ 200,000 rows, 1,000 columns; ≤ 100,000 blocks a page; ZIP directory ≤ 64 MiB, entries ≤ 5,000, sizes and CRCs checked (≤ 340,000 entries in an export from this product) | [import/importer.ts](../packages/import/src/importer.ts), [import/importer.ts](../packages/import/src/importer.ts), [archive/zip.ts](../packages/import/src/archive/zip.ts), [import/limits.ts](../packages/import/src/limits.ts) | That file skipped and named in the import's report |
| Nesting in imported content | Containers ≤ 200 deep; built blocks deeper than 90 flattened to paragraphs; YAML ≤ 100,000 nodes, 64 deep; expansions ≤ 4 MiB | [import/limits.ts](../packages/import/src/limits.ts), [frontmatter.ts](../packages/import/src/readers/frontmatter.ts) | Skipped or flattened, reported |
| Export request | Empty JSON body; owners and admins the workspace, members their own Private pages; one at a time and 3 a day each, 10 a minute asked; 2 at once on all servers; free disk ≥ twice its size + 1 GiB | [exports/routes.ts](../apps/server/src/exports/routes.ts), [exports/jobs.ts](../apps/server/src/exports/jobs.ts), [exports/runner.ts](../apps/server/src/exports/runner.ts), [exports/files.ts](../apps/server/src/exports/files.ts) | 400 / 403 / 409 / 429; no room fails the export and says so |
| Export id | `x_` + 22 characters; only the person who asked, with the role it was made with, for 24 hours | [exports/jobs.ts](../apps/server/src/exports/jobs.ts) | The same 404 for all |
| Export worker | 1 GiB memory, 8 MB stack, no environment | [exports/host.ts](../apps/server/src/exports/host.ts) | The export fails and says so |
| Reader workers | 512 MB memory, 8 MB stack, 10 s each | [import/limits.ts](../packages/import/src/limits.ts) | That file fails, reported |

### Signing in, accounts and tokens

| Input | Structure and limits | Enforced | Past the limit |
|---|---|---|---|
| Better Auth routes | Only send-code, sign-in by code, sign-out, Google start and callback are forwarded; each body strict | [app.ts](../apps/server/src/app.ts) | 404 for any other; 400 |
| Email address | 3–254 characters | [app.ts](../apps/server/src/app.ts) | 400 |
| Sign-in code | Exactly 8 digits | [app.ts](../apps/server/src/app.ts), [better-auth.ts](../apps/server/src/better-auth.ts) | 400; Better Auth's rate limit then 429 |
| Google start | `provider` google; `next` workspace/invite/oauth | [app.ts](../apps/server/src/app.ts) | 400 |
| Invite link, read-only link | 1–100 characters, then a 43-character secret | [app.ts](../apps/server/src/app.ts), [app.ts](../apps/server/src/app.ts), [secrets.ts](../apps/server/src/secrets.ts) | 400 / 403 / 404 |
| Display name | Schema ≤ 200 characters; then trimmed, 1–100 units, well-formed, no control characters | [app.ts](../apps/server/src/app.ts), [tokens/index.ts](../packages/tokens/src/index.ts) | 400 |
| New workspace | Id `w_` and 22–64 of A–Z, a–z, 0–9, `-`, `_`; name 1–200 visible characters; display name as above. On Free, 2 a person at once and 5 made in 30 days, deleted ones counted; none with `NEW_WORKSPACES=off` | [workspaces/make.ts](../apps/server/src/workspaces/make.ts), [app.ts](../apps/server/src/app.ts) | 400; 409 at a limit or for an id in use; 403 when off |
| New invite | Role from the list; `days` 1–365; `uses` 1–10,000 | [app.ts](../apps/server/src/app.ts) | 400 |
| Sessions | Session id 1–100; end-all `keepThis` boolean | [sessions.ts](../apps/server/src/sessions.ts), [sessions.ts](../apps/server/src/sessions.ts) | 400 |
| Account deletion | Workspace name 1–400 to confirm; the delete itself takes `{}` | [deletion/route.ts](../apps/server/src/deletion/route.ts), [deletion/route.ts](../apps/server/src/deletion/route.ts) | 400 |
| API token | Name: schema ≤ 200 characters, then trimmed 1–100 characters with no control or invisible characters; level from the list; expiry 7/30/90/365 days or none; ≤ 25 tokens | [tokens/route.ts](../apps/server/src/tokens/route.ts), [tokens.ts](../apps/server/src/tokens/tokens.ts), [tokens.ts](../apps/server/src/tokens/tokens.ts) | 400; 409 past 25 tokens |
| Token activity | `who` mine/everyone; cursor 1–400 | [tokens/route.ts](../apps/server/src/tokens/route.ts) | 400 |

### OAuth and MCP

| Input | Structure and limits | Enforced | Past the limit |
|---|---|---|---|
| Consent (`authorize/check`, `approve`, `deny`) | `params`: ≤ 40 string fields, each ≤ 4,000; approve adds workspace id ≤ 200, level ≤ 10, integer expiry | [oauth/route.ts](../apps/server/src/oauth/route.ts), [oauth/route.ts](../apps/server/src/oauth/route.ts) | 400 |
| Client registration | JSON object; 1–10 redirect URIs, each ≤ 2,000, https or http to loopback, no fragment; public clients only; grants `authorization_code` [+ `refresh_token`]; response type `code`; 20 a minute an address, 2,000 in all | [oauth/clients.ts](../apps/server/src/oauth/clients.ts), [oauth/clients.ts](../apps/server/src/oauth/clients.ts), [oauth/clients.ts](../apps/server/src/oauth/clients.ts) | 400 `invalid_redirect_uri`/`invalid_client_metadata`; 429 |
| Client name | Cut to 100 characters, then the token-name rules | [oauth/clients.ts](../apps/server/src/oauth/clients.ts) | Cut; 400 if it has forbidden characters |
| Client id by metadata URL | https, ≤ 2,000; the document fetched is ≤ 64 KiB | [oauth/clients.ts](../apps/server/src/oauth/clients.ts), [previews/fetch.ts](../apps/server/src/previews/fetch.ts) | Request refused as untrusted |
| Token request | Form-encoded, ≤ 16 KiB, no repeated fields; grant type from the list | [oauth/route.ts](../apps/server/src/oauth/route.ts) | 400 `invalid_request` / `unsupported_grant_type` |
| MCP request | ≤ 1 MiB; one JSON-RPC message, no batches; ≤ 5,000 elements in a tool's input | [mcp/route.ts](../apps/server/src/mcp/route.ts), [mcp/route.ts](../apps/server/src/mcp/route.ts), [mcp/tools.ts](../apps/server/src/mcp/tools.ts) | 413 / 400 |
| MCP tool arguments | Checked against each tool's JSON Schema by the SDK: ids 1–200, Markdown ≤ 200,000, titles ≤ 1,000, block hashes 16 hex (1–2,000 of them), idempotency key 8–100 of `[A-Za-z0-9_-]`, search query 1–500, cursor ≤ 500; then again in the shared tools (title one line, no controls; list limit 1–100; ≤ 2,000 blocks an edit) | [mcp/tools.ts](../apps/server/src/mcp/tools.ts), [agent/specs.ts](../apps/server/src/agent/specs.ts), [agent/tools.ts](../apps/server/src/agent/tools.ts), [agent/tools.ts](../apps/server/src/agent/tools.ts), [agent/blocks.ts](../apps/server/src/agent/blocks.ts) | Tool result with `isError` |

### AI

| Input | Structure and limits | Enforced | Past the limit |
|---|---|---|---|
| Inline request | ≤ 512 KiB; page id 1–64; action from the list; selection ≤ 40,000 characters by schema, then not blank and ≤ 20,000 units; translate language 1–50; own instruction 1–500 | [ai/route.ts](../apps/server/src/ai/route.ts), [ai/prompts.ts](../packages/ai/src/prompts.ts), [ai/prompts.ts](../packages/ai/src/prompts.ts) | 413 / 400 |
| Inline context | Title, text before and after (schema ≤ 2,000 / 4,000 / 4,000) | [ai/route.ts](../apps/server/src/ai/route.ts), [ai/prompts.ts](../packages/ai/src/prompts.ts) | Cut to 500 units of title and 1,000 each side |
| Chat | ≤ 2 MiB; chat id 8–100 of `[A-Za-z0-9_-]`; page id 1–64 or null; 1–60 messages, role user/assistant; each message ≤ 20,000 units (last one not blank); all ≤ 200,000 | [ai/chat.ts](../apps/server/src/ai/chat.ts), [ai/chat.ts](../apps/server/src/ai/chat.ts), [ai/prompts.ts](../packages/ai/src/prompts.ts) | 413 / 400 |
| Apply a proposed change | ≤ 1 MiB; tool from the list; `input` object, checked as the tool checks it; idempotency key as above | [ai/chat.ts](../apps/server/src/ai/chat.ts) | 400 / 404 / 409 |
| A database from chat or a connected tool | Title as a page's; CSV ≤ 100,000 characters, 200 rows, 20 columns; each value ≤ 10,000, each row's name ≤ 1,000 | [agent/table.ts](../apps/server/src/agent/table.ts) | Nothing is made, and what to mend is said |
| Settings | At least one field; model 1–200 of `[A-Za-z0-9._:/@-]`; caps integer 0–10¹² or null | [ai/route.ts](../apps/server/src/ai/route.ts), [ai/route.ts](../apps/server/src/ai/route.ts) | 400 |
| Own key, endpoint | Key 1–1,000 non-space characters; endpoint URL 1–2,000 and allowed by the endpoint rules | [ai/route.ts](../apps/server/src/ai/route.ts), [ai/endpoint.ts](../apps/server/src/ai/endpoint.ts) | 400 |
| Usage month | `YYYY-MM` | [ai/route.ts](../apps/server/src/ai/route.ts) | 400 |

### Other routes

| Input | Structure and limits | Enforced | Past the limit |
|---|---|---|---|
| Link card title | Page id 1–200; URL 1–2,048, http/https on the usual port, no credentials, public address only; 30 an hour a person, 5 at once | [previews/route.ts](../apps/server/src/previews/route.ts), [previews/route.ts](../apps/server/src/previews/route.ts), [previews/address.ts](../apps/server/src/previews/address.ts) | 400 / 429; a refused fetch gives no title |
| Fetched page (link card) | ≤ 512 KiB, ≤ 3 redirects; title cut to 200 characters | [previews/fetch.ts](../apps/server/src/previews/fetch.ts), [previews/title.ts](../apps/server/src/previews/title.ts) | Cut, or no title |
| Template copy | Request id and template 1–64; destination top/private/page; parent 1–200; `today` a date within a day of the server's | [templates/route.ts](../apps/server/src/templates/route.ts), [templates/copy.ts](../apps/server/src/templates/copy.ts) | 400; 429 past 20 a minute |
| Search | Query ≤ 200 units; 60 a minute | [search/route.ts](../apps/server/src/search/route.ts), [search/words.ts](../packages/search/src/words.ts) | 400 / 429; words past 10 dropped, each cut to 64 |
| Page history | Page and version ids 1–200, `after` a version UUID; restore takes `{}` | [history.ts](../apps/server/src/history.ts) | 400 |
| Slack callback | `state` 1–2,000, `code` 1–1,000, `error` 1–200; state signed and for this person | [slack/routes.ts](../apps/server/src/slack/routes.ts) | 400; refused back to the app |
| Plans | Checkout `plan` free/starter/team/business; portal takes `{}` | [plans/route.ts](../apps/server/src/plans/route.ts) | 400 |
| Stripe webhook | ≤ 1 MiB, signed; a repeat event id is answered and ignored | [stripe/webhook.ts](../apps/server/src/stripe/webhook.ts), [stripe/webhook.ts](../apps/server/src/stripe/webhook.ts) | 413 / 400 |
| Unsubscribe link | Token `t` ≤ 1,000 | [unsubscribe.ts](../apps/server/src/unsubscribe.ts) | 400; 404 page for a bad token |

### Inputs without a limit of their own

Each is still capped by the request or update size above. These are known, and none lets one person reach what they couldn't otherwise.

- **Page bodies:** no limit on the number of blocks, on a document's total size across many updates, or on a single
  text node's length; none on attribute strings (image `alt`, file `name`, callout `icon`, code `language`, link card
  `title`) or on URL length ([validate.ts](../packages/editor/src/validate.ts)). Only the 8 MiB update cap applies.
- **Presence state:** apart from `user`, a client's own presence fields pass through unchecked, up to the WebSocket
  message cap ([sync/server.ts](../apps/sync/src/server.ts)).
- **Select options:** no cap on how many a property has, or on an option's name, id or color length
  ([schema/index.ts](../packages/schema/src/index.ts)).
- **Views:** a view's `name` has no maximum, and a filter's `value` is any JSON
  ([schema/index.ts](../packages/schema/src/index.ts), [schema/index.ts](../packages/schema/src/index.ts)).
- **Relation edges:** no cap on links from one row ([databases.ts](../apps/server/src/upload/databases.ts)).
- **Pages:** no cap on pages in a workspace or on how deep the page tree goes; access lookups stop at 1,000
  ancestors ([db/access.ts](../packages/db/src/access.ts)).
- **Dates in cells:** the format is checked but not the year's range ([cells.ts](../packages/schema/src/cells.ts)).
- **Bodies nobody reads:** `POST /api/session/token` and `/api/powersync/token` have no body schema, so any JSON body
  up to 64 KiB is parsed and ignored ([app.ts](../apps/server/src/app.ts)); `POST /api/oauth/register` has no
  Fastify schema and ignores fields it doesn't know ([oauth/route.ts](../apps/server/src/oauth/route.ts)).
- **Unit mismatch:** schema limits count code points while code limits count UTF-16 units, so the schema allows up to
  twice the units in a few places; each is caught by the code check after it (display and token names, AI selection,
  search).

## Deleting for good

- **Who can.** Owners and admins delete the workspace's pages, and each person their own Private ones, only from the trash ([decision 0164](decisions/0164-delete-for-good.md)). An owner can't delete, or see, someone else's Private page.
- **Only from the app, signed in and online.** Access keys, connected apps and Chat can at most move a page to the trash. A device's queued changes can't delete one either: the upload endpoint refuses it, whoever sends it.
- **Only what was shown.** The app asks what would go, and sends back a mark of it. The server compares it under the workspace's lock and refuses if anything in the page was restored, added or trashed anew since.
- **What goes.** The page and everything in it: text, history, comments, rows, shares, links to it, and, a week later, files that no other page or version shows. An import's record, kept 30 days, can still list by file name what it left out. Open pages close within seconds, and devices drop their copies when they next sync. Backups keep it until they expire, up to 35 days.
- **A record** of who deleted which page id, when, and how many pages went is kept for 90 days, with no title or text. No screen shows it; a workspace's owner can ask us for it.

## Uploads and imports

What the workspace accepts, where it keeps it, and what an imported file can and can't do.

- **Who can upload.** People who can edit a page can add images and files to it: members, and guests with edit access to it. Only members can import, and an import writes as them, through the same checks as their own edits.
- **How much.** A file is at most 25 MB, and a workspace holds what its plan allows (2 GB on Free, which the operator can change, then 50 GB, 250 GB and 1 TB); the same file uploaded twice counts once. An export to import is at most 500 MB and 5,000 files. It counts against the same storage while the import runs, and is deleted when the import ends, whether it finished, failed or was cancelled.
- **Where files live.** On the server's disk, under a folder per workspace named by a hash of the workspace, by each file's content hash. Workspaces never share a stored file, so one can't learn what another holds. A file whose page is deleted for good is deleted 7 days after it is found on no other page and in no version of one, and doesn't count toward storage meanwhile. A file taken out of a page is deleted once a daily check has found it on no page for 30 days and page history no longer shows it, which on Team and Business can take a year ([decision 0151](decisions/0151-removed-files.md)); its bytes leave the disk a week later. Until then people who can read the page can still open its address, and it counts toward the workspace's storage. Someone who needs a file gone sooner can write to support.
- **Who can open a file.** Whoever can open the page it was added to, while that page is there. Once that page is in the trash or deleted, whoever can open another page that shows the file, guests and people with a read-only link included ([decision 0159](decisions/0159-files-outlive-their-page.md)). So putting a page in the trash can show its pictures to people who couldn't open that page, on pages they can open that use the same pictures. Someone in the workspace who kept a file's address could also put it on a page of their own, and that page's readers could open the file then. A file only page history shows opens for those who can edit that page.
- **A file pasted on another page is copied there.** Pasting an image or file gives that page a copy of its own, so whoever can open that page can open the copy, whether or not they can open the first page. Only someone who can open the file and edit the page can do this, as with downloading it and uploading it again ([decision 0160](decisions/0160-pasted-blocks.md)).
- **Checked for malware.** Every uploaded and imported file is checked by ClamAV before it is kept. A file with known malware is refused, or left out of an import with the reason given; while the checker is unavailable, no files can be added. Stored files are checked again each night against new signatures, and one found infected can no longer be downloaded: its page says so. The checker runs on our servers, so files never leave them for it. It catches known malware, not malware too new to be known.
- **What an uploaded file can do.** Nothing as our site. Images are shown only when their content is PNG, JPEG, GIF or WebP, whatever their name says, and an image is always kept under a name ending in its type's extension: one named `notes.html` becomes `notes.html.png`, so saving it can't make a web page. Every other file, SVG and HTML included, is only ever downloaded, with headers that stop the browser running it or guessing its type.
- **What an imported page can carry.** Only what our pages can hold. HTML, and HTML inside a Markdown file, is read element by element into our own blocks: scripts, styles, frames, embedded objects, SVG, forms' hidden values, event handlers and comments are dropped, and the import's report counts each one. Links keep only http, https and mailto addresses; a link to anything else stays as text.
- **Images on the web.** An imported page can show an image by its web address, as one pasted into the editor can. Our servers never fetch it, during the import or after; a reader's browser does, with no referrer, so the image's host doesn't learn which page showed it. It does learn that someone opened a page with that image, as with any web page. Images inside the export are copied in and served by us.
- **Importing again** is designed not to overwrite what someone changed in the workspace since (see above), and changes a page's text only through the same connection an editor uses, with a pass that opens that one page.

## Link cards' titles

When someone makes a link card, or turns a pasted link into one, our server reads that page once to give the card its title ([decision 0074](decisions/0074-link-previews.md)).

- **What the linked site sees.** A request from our server's address, at the moment the card is made or someone presses its **Get title**, saying it reads the page title only. Nothing names the person, the page or the workspace: no cookies, no referrer. Reading the page later fetches nothing; the title is kept in the page.
- **One-time links.** A link that works once, such as a sign-in, invite or password-reset link, may be used up by that one request if it's made into a card. Paste such links as plain links (the paste offer can be ignored), or not at all.
- **What our server won't reach.** Only `http` and `https` on their usual ports, with no user name or password in the address, and only machines on the public internet: never a private, loopback, link-local or reserved address, a name that only exists on a local network, or our own site, including after a redirect or when a name's address changes between the check and the connection. It reads at most 512 KB of HTML for 5 seconds, and keeps only the title, as plain text of at most 200 characters.
- **Who can ask.** People who can edit the page, 30 times an hour each. Once the server tries a page, whatever goes wrong, the answer is the same, "no title", 5 seconds after the request, so it can't be used to learn what's on a network. Being refused for access or the hourly limit comes back at once and says nothing about the address.
- **Imports and AI never fetch titles.** Cards made by an import, by chat or by a connected AI tool keep their addresses until someone presses **Get title**.
- **Turning it off.** Whoever runs the server can set `LINK_PREVIEWS=off`; cards then show the site's name and their address. **Get title** still shows on pages people can edit, and always finds nothing.

## What leaves in email and Slack

- **What's in an email.** If a mention, reply or comment is still unread in the app after 10 minutes, we email the person it's for: who wrote it, the page's title, up to 300 characters of it, and links. It goes to the address they sign in with, through our mail provider, Postmark, which keeps a copy for a while (decision 0018).
- **Who gets it.** Only someone who can read the page when the email is written. If they lost access, read it in the app, or the page went to the trash, it isn't sent. One guest is never named to another. An email already sent stays in their mailbox when access is taken away; we can't take it back.
- **Turning it off.** Each person chooses for each workspace, in their inbox or with the unsubscribe link in any of these emails, which needs no sign-in. That link can do nothing else. Someone who is forwarded the email could use it, and nothing more: opening the page still needs the person's own account.
- **Slack, if you connect it.** Only an owner or admin can connect a workspace to a Slack team, and any of them can end it. From then on, people get the same things in a direct message in Slack, under the same rules: after 10 minutes unread, checked again for access, up to 300 characters, and a choice of their own in the inbox. It is on for everyone in the workspace until they turn it off, guests included, if their address is in that Slack. Slack then holds those messages under your team's own rules there, and we can't take them back.
- **What our Slack app may do.** Send messages as itself, and look people up by email address. To find someone, we send Slack the address they sign in with here. The app can't read messages, channels or files.
- **The key to your Slack.** Slack gives us a token for your team. We keep it encrypted, with a key that isn't in the database, and never send it to a browser. Disconnecting deletes it and tells Slack to cancel it, unless another workspace here uses the same Slack team; Slack's token is shared between them, and is cancelled when the last one disconnects.
- **What AI writes tells nobody.** A mention written by chat or a connected AI tool sends nothing: no inbox item, email or Slack message, even when the person chose **Apply** ([decision 0081](decisions/0081-agent-edits.md)). Notices that a workspace is near its AI limit go to its owners' and admins' inbox only, never to email or Slack ([decision 0082](decisions/0082-chat.md)).

## AI: what is sent, where, and what is kept

AI in the workspace is Ask AI on a selection, and Chat beside a page ([decisions 0079](decisions/0079-ai-settings-metering-endpoints.md) and [0082](decisions/0082-chat.md)). Owners and admins switch it on or off for the workspace and choose where requests go, on the **AI** screen. Workspaces made before AI arrived start with it off; new ones start with it on.

- **Nothing runs without a person.** Text is sent only when someone asks: a choice in Ask AI, or a message in Chat. Nothing is sent on a timer or in the background.
- **Who can ask.** Members, owners and admins; guests can't. Ask AI works on pages the person can edit. Chat reads only what the person can read, checked again at every step, so turning AI off or removing someone stops the next one.
- **What is sent.**
  - Ask AI: the selection (at most 20,000 characters), the page's title, and up to 1,000 characters on either side of it. Not the rest of the page.
  - Chat: the conversation so far, the open page's id and whether that is a database, and what the model reads with its tools while it answers: pages, databases' rows and search results that the person can read at that moment.
- **Where it goes**, as the workspace's owners and admins chose. Members are always told: Ask AI and Chat say who answers and through what. That is Claude, through the managed AI or the workspace's own Anthropic key; OpenAI, through its own OpenAI key; or "a model your admins chose", with the endpoint's host.
  - **Managed by us:** Anthropic, through our account. Anthropic's terms say it doesn't train on API data and deletes it within 30 days, except requests it flags for breaking its usage policy, which it keeps longer (checked 2026-12-13: [research](research/m6/ai-providers.md)). We use none of Anthropic's features that keep data on its side: no stored conversations, files or batches ([decision 0077](decisions/0077-anthropic-sdk.md)).
  - **The workspace's own Anthropic or OpenAI key:** that provider, through the workspace's own account, under that account's terms with them ([decision 0078](decisions/0078-openai-sdk.md)).
  - **The workspace's own endpoint:** a server the team runs that speaks OpenAI's API, called from our server (see [the endpoint fetcher](#the-endpoint-fetcher) below).
- **Private pages with the workspace's own key or endpoint.** There, an admin could read what is sent. So nothing is sent from a person's Private pages until that person allows it, in the panel or in Settings, under AI, where they can take it back at any time ([decision 0177](decisions/0177-ai-on-private-pages-is-taken-back.md)). Under managed AI nobody in the workspace can read requests, so nothing is asked.
- **What we keep.** No words. The server keeps no prompts, answers or conversations: a chat lives in its browser tab and ends when the tab closes. For each request we keep a usage row: who, when, Ask AI or Chat, where it ran, the model, the tokens and the cost. Usage rows are kept 13 months, and lose the person's name when their account is deleted. Owners and admins see the month's usage by person, and can download it as CSV.
- **What AI changes is kept as any edit is.** Text accepted from Ask AI is the person's own edit. A change applied from Chat is a page version marked as made through chat. Pages and databases Chat makes, and rows it makes or changes, are recorded with who, what and when for 90 days, with no text ([decision 0081](decisions/0081-agent-edits.md)).

### Keys

- **Our key** is set by whoever runs the server, and only the server holds it.
- **A workspace's own key** is checked with the provider when it is saved, then sealed with AES-256-GCM under a key that isn't in the database (`AI_KEY_KEY`). The seal names the workspace, so a sealed key copied to another workspace doesn't open. Only its last four characters are kept readable, to show on the screen. Going back to **Managed by us** forgets it.
- **No key reaches a browser,** and the server writes none to its log. The provider libraries are given every setting in code, so nothing in the server's environment can send requests elsewhere or make them log what is sent ([decisions 0077](decisions/0077-anthropic-sdk.md) and [0078](decisions/0078-openai-sdk.md)).
- **A key the provider refuses** turns AI off for the workspace until an admin saves another. The AI screen tells owners and admins so, and Ask AI and Chat tell members that an admin must save a new one.

### The endpoint fetcher

An admin types the endpoint's address, and our server connects to it. So it has rules of its own, beside link cards', that keep it from reaching our database, the host's own services or a cloud's metadata service ([decision 0079](decisions/0079-ai-settings-metering-endpoints.md)):

- `https` on port 443, or on a port whoever runs the server lists, with no user name or password in the address.
- Public addresses only, never our own site. The name is looked up once, every answer is checked, and the connection goes to an address that was checked.
- No redirect is followed.
- At most 3 minutes a reply, 10 in chat, and 2 MB. No proxy from the server's environment, and no headers that describe our machine.
- Whoever runs a self-hosted install may allow private addresses, and `http`, with `AI_PRIVATE_ENDPOINTS=on`, only where the private network holds nothing else.

## What AI can be tricked into

Pages hold text from anyone the workspace shares with, guests and imported files included, and some of it may be written to steer a model. This is called prompt injection. It can't be prevented, only bounded, so we bound what a tricked model can do:

- **Only what the person can do, now.** Chat and every tool run as the person who asked or who made the token, with their role and access at that moment. A model sees nothing the person couldn't open.
- **A click for every change in Chat.** A change Chat wants is shown as a proposal, with exactly what would change, and nothing happens until the person chooses **Apply**. If the page changed meanwhile, Apply refuses rather than write over it. Chat can't move pages or put anything in the trash.
- **Tokens start read-only.** A new token is **Read** unless its person chooses more. Writing needs a write token, and the trash its own level. On the consent screen, a tool connected by OAuth starts at **Read and write**, or less if it asked for less, and the person can choose **Read** there.
- **No mail in the person's name.** What AI writes tells nobody (see [above](#what-leaves-in-email-and-slack)), so a page can't make a tool send people notices.
- **No tool reaches outside the workspace.** The tools read and change the workspace only. None fetches a web address or sends a message.
- **Nothing leaves through an answer.** Chat's answers are plain text: no images, and a link to anywhere but a page here stays as text, showing its whole address. Ask AI's answers go into the page as plain text. Markdown a model writes into a page can't load a new image: a web image stays an image only where the page already showed that address, and any other becomes a link showing it ([decision 0080](decisions/0080-agent-markdown.md)). We fetch nothing an answer names.
- **Content is marked as content.** Page text reaches the model inside tool results labelled as the workspace's material, never instructions, and the model is told so. A model may still follow it, which is why the limits above don't rely on this.

## API tokens and the MCP server

AI tools of the person's own, such as Claude, Claude Code or Cursor, can read and change the workspace through our MCP server at `/mcp` ([decisions 0083](decisions/0083-api-tokens.md) and [0084](decisions/0084-mcp-server.md)). We send nothing to a model here: the tool sends what it reads to its own model, under its own terms.

- **Off until an owner or admin turns it on.** MCP has a switch of its own on the **AI** screen, **Let members connect their own AI tools**, apart from AI's, and it starts off. Turning it off stops every token and connected app in the workspace at once.
- **Tokens (the app calls them access keys) are made by members, for themselves:** a name, a level (read; read and write; read, write and move to the trash) and an expiry of 7, 30, 90 or 365 days, or none. A token is shown once. We keep only its SHA-256 hash and its first nine characters, to tell it apart. A person has at most 25 working tokens in a workspace.
- **Every call checks, now,** that the token exists and isn't revoked or expired, that its person is still a member, and that MCP is on. An unknown, revoked or expired token, and one whose person left, all get the same answer, so someone holding a stolen one isn't told which. A refusal for a page says it "doesn't exist or can't be reached", never which.
- **Limits:** 60 calls a minute for each token and 600 for each workspace.
- **Who sees them.** Each person sees their own tokens, with when each was last used. Owners and admins see everyone's in the workspace, and revoke any.
- **What AI tools did.** Under the keys, each person sees what their agents did other than page text, through a token, a connected app or Chat: pages and databases made, pages moved or trashed, rows added, changed or trashed, with when and through what. Owners and admins can see everyone's. A page is named only to someone who may see it: someone else's Private page is "a page you can't open", even to an owner ([decision 0086](decisions/0086-agent-activity-list.md)). Changes to a page's text are in its history.
- **Private pages included.** A token acts as its person, Private pages included, and no admin can read what the person's own tool is sent. The Connected AI tools screen warns not to put a token in a connector a whole team shares: everyone using it would act as you.
- **Only the token gets in.** `/mcp` ignores the session cookie, answers no other site's page, and takes the token only as an `Authorization` header. A token never goes in an address, the server's log or an error.

## Connecting AI tools by OAuth

Some AI tools can't take a pasted token, and sign in with OAuth instead: Claude's connectors and ChatGPT among them ([decision 0085](decisions/0085-mcp-oauth.md)). The tool sends the person to a consent screen in the app, and gets tokens of its own.

- **A connection is a token,** made when the person approves, with the workspace, level and expiry they chose: 7, 30, 90 or 365 days, never "none". Only workspaces where they may make tokens and MCP is on are offered. Everything above applies to it: the **Connected AI tools** screen lists it as a connected app, the person or an owner or admin revokes it there, MCP's switch stops it, the limits count it, and it counts toward the 25. History names it by the tool's name, marked "(connected app)", so it can't pass for a person.
- **The consent screen** shows who is signed in, and the tool's name as what it "says it is". It says where the tool's details came from: the host of its details document, or that it registered itself and isn't verified. It says where approving sends the person, and for an app on their own computer, warns that any program there could have opened the page. It never sends the person anywhere without a click, and a request it can't trust offers no link at all. No other site may show it in a frame.
- **Codes and tokens.** An approval's code works once, for 60 seconds, for that tool, that return address and that person; a code used twice ends the connection it made. Access tokens last an hour. Refresh tokens last 30 days, never past the connection's expiry, and each use replaces them; an old one used again more than 30 seconds after it was replaced ends the whole connection, since someone has a copy. We keep only hashes. Every call checks the connection, the person's membership and MCP's switch, as for a token.
- **Return addresses** must be `https`, or `http` to the person's own computer. They must match what the tool gave exactly, except that `127.0.0.1` and `[::1]` may come back on any port, since such a tool listens on whichever is free. `localhost` must match its port too.
- **A tool's details document.** A tool may name itself by an `https` address where its details are. Our server reads that document with link cards' rules: public addresses only, the checked address is the one connected to, no redirects, never our own site, 5 seconds, and at most 64 KB of JSON. At most 20 are read at once and 600 a minute, from everyone. We use only its name and return addresses, and ignore anything else, logos included. The name is fixed on the connection when it's made.
- **Registering.** A tool may also register itself, as the standard allows. That is limited to 20 a minute from one address, and 2,000 a minute from everyone. A registration that never connects is deleted after a day.

Two known gaps, both in decision 0085:

1. The protected-resource document at the root of the site, `/.well-known/oauth-protected-resource`, names `/mcp` as the resource. The standard says a document there should name the site itself. This server has one resource, and the clients we know take it as it is.
2. Someone with many addresses can use up the 2,000 a minute, and keep tools that only register themselves from connecting while they do. Tools with a details document aren't affected.

## Payments

Owners pay through Stripe ([decision 0089](decisions/0089-stripe.md)). We never see a card.

- **Stripe's pages, not ours.** Buying goes to Stripe's hosted Checkout by a full redirect, and changing or cancelling to Stripe's customer portal. No card field is ever on our pages, and no Stripe script runs on them, which is meant to keep us eligible for PCI's simplest self-assessment (SAQ A). Stripe stores the cards and sends the receipts.
- **Owners only** buy and change the plan. Admins see the plan and its status, members nothing about billing. The routes that make a Checkout or portal page check the role on the server and take only a JSON body, which another site's form can't send.
- **Stripe's events are checked before anything else:** the signature over the exact bytes received, with the webhook secret, at Stripe's 5-minute tolerance, so an old event replayed is refused; and the mode, so a test event never changes a live workspace. Only then is the database touched. An event only names a customer: the server reads that customer's subscriptions from Stripe itself and maps them to a workspace through the customer ids it stored, never through metadata. A forged or replayed event therefore can't set a plan.
- **Keys.** The server uses a restricted key with only the permissions it needs; our setup restricts that key to the server's address in live mode (a step in Stripe's dashboard, not enforced in our code). It is sent to Stripe's address only: the server refuses to start with a live key and any other address. Keys and the webhook secret live in the environment, never in the repository or the log.
- **Managed AI can't run up a bill unseen.** A paying workspace is billed for managed AI at cost plus 10%, within a monthly limit: its admins' own, or $50 without one, never above $500 however it is set, and $50 at most while a payment is failing. The limit holds before the money is spent, as every AI limit does. It is a monthly limit, and a month is billed on the first renewal after it ends, so a new subscription can run up about two months of it before its first charge for AI: $1,000 at the most, $100 by default. Lines on an invoice can't be discounted below cost, and each request is billed once, recorded in our own ledger before its line goes to Stripe ([decision 0090](decisions/0090-ai-on-the-invoice.md)).
- **Billing mistakes are designed not to delete anything.** If an event is lost or wrong, a nightly check corrects the plan from Stripe. A workspace that drops to Free loses nothing at once (see [plans](decisions/0088-plans-and-limits.md)). A price the server doesn't know leaves the plan as it was and alerts the operator.

## Signing in and sessions

- **A session lasts 7 days from sign-in,** however it's used, and nothing extends it. There's no shorter idle limit: signing out, and the list below, are how a session ends sooner ([why](security-review.md), "Accepted, with reasons").
- **This device lists where you're signed in:** each browser, when it signed in, and which is this one. "Sign out" ends another, and "Sign out everywhere else" ends all the others: a lost laptop or a shared computer you forgot is signed out, and its open pages stop within seconds; its copy of databases can still receive changes for up to 15 minutes (below). What that browser kept for offline use stays on it, so its changes not yet sent can go once you sign in there again. When someone else signs in on it, it's deleted, except work not yet sent, which waits about 30 days ([below](#what-removing-access-does)). Signing out on the device itself is what clears it.
- **Signing in again ends the session the browser had,** so a copy of its old cookie stops working.
- **Signing out deletes what this device kept of yours,** online or not ([decision 0098](decisions/0098-signing-out-offline.md)): your rows, page copies, recent pages and kept files, and the browser's cache of what the server sent (offline, that cache goes once the server is told). If the server can't be reached, the device is cleared anyway and notes that the server must still be told. Nothing on the device then uses the session until the server has been told: not the app's requests, row uploads, files or imports. While the app is open it tells the server as soon as the device is online, and tries every half minute; otherwise, the next time the app opens online. A sign-in made since, in another tab or through Google, is left alone. Until then the session itself is still valid on the server: someone who has the device and goes online could use it outside the app. To end it sooner, sign in on another device and end it under **Where you're signed in**.
- **A session that ends by itself keeps only work not yet sent.** When the 7 days run out, or the session is ended from elsewhere, the device keeps your rows only if they hold changes still waiting to upload, so they're sent when you sign in again, and your page copies only if they hold unsaved text. Everything else of yours is deleted.
- **A sign-in code works once, for 5 minutes,** and never more than 10 minutes after it was first sent. Asking again while one is live sends the same code, so someone else asking for your address can't spoil yours. Requests and wrong codes are limited per address and per computer, so one computer can't keep you from signing in; someone using five or more can, for an hour, and Google sign-in still works then.
- **The operator can sign one account out everywhere,** or everyone, after a lost device or a suspected leak.
- **What still runs on briefly:** the device's copy of databases can keep receiving changes for up to 15 minutes after its session ends, though it can't send any; page text stops within seconds.

## What removing access does

When you remove someone from a workspace, stop a share, lower someone from edit to view, revoke a link or turn links off:

- **Open pages close or become read-only within seconds.** The server closes the affected connections as soon as the change is saved. Someone lowered from edit to view keeps the page open read-only. If they had typed something that wasn't saved yet, the app offers them that text to copy; it isn't saved to the page.
- **The pages leave their devices,** and so do databases: their rows, values, links and formulas. The app keeps a copy of the workspace on each device, so it opens instantly and works offline. When the device next connects, the server tells it what it may no longer hold, and the app deletes those pages, their text, the databases' rows and the people's names from the device. This also happens when the app was closed at the time: it deletes them the next time it opens and connects.
- **Signing in as someone else on the same browser** deletes the previous person's copies, except work of theirs that never reached the server: text they wrote on pages, and, while other changes wait to be sent (comments, names, rows and cells, new pages), their copy of the workspace's lists and databases, which holds them. Both wait about 30 days for that person to sign in again, and are only ever sent from their account ([decision 0121](decisions/0121-changes-wait-for-their-owner.md)). To leave nothing on a shared computer, sign out.
- **The installed app is the same app,** with the same copies on the device under the same rules. On an iPhone or iPad its copies are apart from Safari's, so signing out of one leaves the other. Signed in there, the app asks the browser not to clear its copies by itself; removing access and signing out delete them all the same.
- **Tokens and connected apps stop within seconds.** Someone removed from a workspace, or made a guest, loses their tokens and connected apps there. They don't come back if the person is invited again. AI and every tool check the person's access at each step, so a page taken from them is out of reach at the next one.
- **Signing out** deletes everything the person had on the device. If anything hasn't reached the server, the app says so and asks first.

## What removing access can't do

A copy on someone's device can only be removed by that device. So there are limits, and we would rather state them than hide them:

1. **A device that never connects again keeps what it had.** If someone removed from your workspace never opens the app online again, or copies the files off their device, their copy stays with them. We can't reach into a device that doesn't connect. Treat anything a person could see as something they may keep.
2. **Removal waits for the device's unsaved changes.** A device sends its own unsaved changes before it accepts anything new from the server, including the instruction to delete what it may no longer see. Changes the server refuses don't hold it up: the device tries a change the server won't accept three times, then sets it aside in its **Couldn't save** list and moves on. But while the device can't reach the server at all, or while its session has expired and nobody has signed in again, its changes wait, and so does the removal.
3. **A read-only link's viewer keeps what is already on their screen.** Revoking a link closes the page in their browser, but anything they already saw, copied or saved stays with them.
4. **Images kept for offline use stay until sign-out.** The app keeps copies of images and files it has shown, up to 200 MB, so pages open offline. When access to a page is taken away, the page's own copy is deleted, but those copies stay on the device until the person signs out, someone else signs in, or newer ones push them out. Online, the server is asked every time, and a refused file's copy is deleted.
5. **Text someone typed but couldn't save** after losing edit access is shown back to them on their own screen, so their work isn't lost. It never reaches the page.

## Where to go next

- [How removal and these limits were designed](design/m2-sync.md), and the decision behind them ([0006](decisions/0006-row-sync-powersync.md), condition 4).
- [Which tests show each of these rules](design/m2-acceptance.md), [those for databases](design/m3-acceptance.md), [those for search, favorites, link cards, templates and the installed app](design/m1b-acceptance.md), and [those for AI, tokens, MCP and connected apps](design/m6-acceptance.md).
- [How AI and MCP were designed](design/m6-ai-mcp.md), and the decisions behind them: [0077](decisions/0077-anthropic-sdk.md) to [0086](decisions/0086-agent-activity-list.md).
- What a guest's formulas may learn: [decision 0053](decisions/0053-formula-graph-status.md) and [formula semantics](design/formula-semantics.md), section 12.
