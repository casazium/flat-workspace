# M1: the editor app

Status: **approved by the product owner on 2026-11-25** (all three questions answered yes), then revised from an independent review (Opus): block ids, invite sign-in scoped to a workspace, an offline app shell, a staging step, and cache safety. Milestone M1 of [proposal v3](../research/proposal-v3.md) ("Build plan": all MVP block types; Yjs bodies persist and compact; first paint under 150 ms on a 5,000-block page). It builds on three accepted decisions: [0005](../decisions/0005-editor-tiptap.md) (TipTap 3 on our own schema), [0007](../decisions/0007-page-bodies.md) (Hocuspocus with our own log, compaction and update gate) and [0012](../decisions/0012-web-app-stack.md) (React and Vite in `apps/web`).

## Goal

A design partner can open the web app, make pages and write in them with every MVP block type. A second browser sees the edits live. Reopening a page is instant, and edits made offline merge when the connection returns. This is the first time the product, rather than a calculator or a report, can be put in front of a partner.

## What already exists

- **`packages/editor`:** our ProseMirror schema for every MVP block type, `parseDoc` validation, and Yjs encoding through `y-prosemirror`.
- **`spikes/editor-bench`:**
  - TipTap extensions generated from our schema, with no StarterKit;
  - a mount with a cached-HTML first paint (about 28 ms throttled on 5,000 blocks);
  - live collaboration through Hocuspocus, tested with two and three browsers.
- **`spikes/page-bodies`:**
  - the collaboration server: access checks, the incremental update gate, a Postgres snapshot plus log with compaction, a writer fenced by epoch, and "saved" from a persisted acknowledgement;
  - covered by fuzz, crash and race tests;
  - it uses the Postgres container in `spikes/row-sync/docker-compose.yml`, which CI already starts.

M1 mostly promotes spike code into real services and builds the editing interface around it.

## Scope

**In M1:**

- **Services:**
  - `apps/sync`: the page-body service, promoted from `spikes/page-bodies` with its tests.
  - A minimal `apps/server`: an invite sign-in per partner workspace, and endpoints to list, create, rename, trash and restore pages.
- **The editor in `apps/web`:**
  - every MVP block type;
  - a slash menu;
  - Markdown-style shortcuts (`#`, `-`, `[]`, `>` and so on);
  - block drag handles;
  - a saved indicator;
  - presence, with identity from the token.
- **Offline and instant open:**
  - an app shell that loads offline;
  - the cached-HTML first paint;
  - `y-indexeddb` as the local copy;
  - offline edits queued and merged.
- **Links:** page links and page mentions, from the page list. Link cards show the URL and title the user typed; previews need a server fetch and come later.
- **Long pages:** partial mounting, the condition of decision 0005, with its own short design first.

**Not in M1:**

| Item | Where it goes |
| --- | --- |
| Real accounts | M2 (Better Auth). M1 has invite sign-in per workspace. |
| Permissions and sharing | M2 |
| The page tree as synced rows | M2. M1's page list comes from `apps/server` and is replaced then. |
| Person mentions | M2, once users exist |
| Image and file uploads | After `apps/server` handles files. M1 supports images by URL. |
| Comments and page history UI | M5, with re-anchoring comments after a repair (0007 follow-up) |
| File blocks and link-card previews | After `apps/server` handles files and fetches. So M1's "all MVP block types" excludes these two, by the product owner's decision |
| Databases inside pages | M3 |

## Pull requests

Each is a small pull request that leaves the repository buildable and tested, with positive, negative and edge-case suites. Each dependency is added in the pull request that first uses it ([decision 0014](../decisions/0014-m1-editor-dependencies.md)).

1. **Decision record 0014** for M1's dependencies. Licenses are checked against the allowlist: no `@tiptap-pro`, and no StarterKit.
2. **The editor wrapper moves into `packages/editor`,** behind its own entry point, `@workspace/editor/tiptap`.
   - The main entry, which `apps/sync` and the importer load, never loads TipTap.
   - `pnpm boundaries` enforces this: only `packages/editor/src/tiptap/` may import `@tiptap/*` inside that package, and only `apps/web` and the spikes may import the wrapper.
3. **`apps/sync`.**
   - The spike's server, gate, store, writer and repair move over with their tests.
   - Database migrations replace the spike's setup SQL.
   - The service is configured from the environment, and refuses to start in production with the development secret.
   - **Presence** gets its identity from the verified token (0007 follow-up).
   - **Idle pages are unloaded,** and the gate's shadow memory is recorded per loaded page (0007 condition 3).
4. **A minimal `apps/server`.**
   - Fastify, with an **invite sign-in.** Each partner workspace gets invite links that issue the signed token `apps/sync` verifies, scoped to that workspace.
   - `apps/sync`'s access check means: the page belongs to the token's workspace and isn't trashed. This is not one shared login, so a staging host partners can reach is safe.
   - **Pages:** list, create, rename, trash and restore.
   - **Creating a page writes only the page row;** its body is made on first open, through the gate (0007 condition 1).
   - **The page table is shaped like the proposal's page row:** workspace, title, icon, parent, order and epoch. M2 then changes the transport, not the data.
     - As built: the writer's epoch lives with the body (`page_bodies.page_body.holder_epoch`), not on the page row, and order is a byte-ordered string key. M1 signs people in as members of one workspace (`app.member`), which M2's accounts replace.
   - M2's plan removes the invite sign-in when real accounts arrive.
5. **The editor page in `apps/web`: the first demo.**
   - A sidebar of pages, and a page route with the editor mounted from the wrapper, connected through the Hocuspocus provider.
   - A saved indicator driven by the persisted acknowledgement.
   - **Block ids.** A plugin gives every new block an id and renews ids duplicated by splitting a block or pasting. The gate rejects duplicate ids, so without this, ordinary typing would get the client disconnected. It also gives import (M4) and comments (M5) stable ids.
   - **Markdown-style shortcuts** (`#`, `-`, `1.`, `[]`, `>`, ```` ``` ````, `---`), so the first demo can make real structure, not only paragraphs.
   - **The short design for partial mounting** is written alongside this PR, so later PRs don't build in full-mount assumptions.
6. **Staging.**
   - The three services, Postgres and secure websockets on a staging host, with seeded demo pages.
   - The hosting choice is the product owner's, asked when this PR starts. This closes the "Staging" task, and lets decision 0007's load time be measured somewhere other than a laptop.
7. **Editing interface.**
   - The slash menu.
   - Keyboard behaviour for lists, to-dos, toggles and tables.
   - Drag handles, callouts, code blocks, dividers, link cards, and page links and mentions.
   - **Images by URL:** http and https only, loaded with `referrerpolicy="no-referrer"`, under the editor's own content security policy.
   - **Every block the interface can create is tested** to pass `parseDoc` and carry only our attributes. Paste is re-checked for every new parse rule (decision 0005 conditions 2 and 3).
   - As built, this step is split in two pull requests:
     - **7a:** the keyboard behaviour; a slash menu built as our own small plugin, so it adds no dependency; to-do checkboxes and toggles as node views; callouts, code blocks, dividers and tables from the menu; images by URL; and the test that every block the interface creates passes `parseDoc`. It adds no parse rules, so paste is unchanged. Images by URL needed one schema change: `image` gains an optional `url`, and validation requires exactly one of `url` or `attachmentId`.
     - **7b:** drag handles, link cards, page links and mentions.
       - As built, a drag handle beside the hovered block hands it to ProseMirror's own drag and drop, and Mod-Shift-Up and Mod-Shift-Down move a block without a mouse.
       - Page links and mentions get their titles and names from a store the app keeps current, so a rename shows everywhere at once. Members come from a new `GET /api/members`.
       - Mentions cover people, pages and dates.
       - Link cards show the link and its host. Their previews wait for server-side fetching, as planned.
8. **Offline.**
   - **An app shell that loads offline,** through `vite-plugin-pwa`, with its own decision record.
   - **`y-indexeddb`** for queued edits and instant open, and an online and offline indicator.
   - **The cached-HTML first paint.** The HTML is generated only from a document that passed `parseDoc`, through ProseMirror's serializer, never from strings the server sends.
   - Both caches are keyed by user and schema version, purged on revocation (4403) and sign-out, and the local copy is validated before mounting.
   - **Recovery** for local content that can't be saved: reload from the server and keep a copy of the local text (0007 follow-up).
   - **Split and retry** for offline edits over 8 MB (0007 follow-up).
   - As built ([decision 0016](../decisions/0016-offline-app-shell.md)), this step is split in two:
     - **8a:**
       - our own service worker instead of `vite-plugin-pwa`, which would bring a large build-time tree;
       - `y-indexeddb` page copies keyed by user and schema fingerprint;
       - the first paint from the validated local copy through the serializer, with no stored HTML;
       - a session snapshot, so the workspace opens offline.
     - **8b:** recovery and split-and-retry.
       - As built, recovery:
         - When the server refuses what a device holds (4422), or a page's update is over the 8 MB limit, the page keeps the device's text for the person to download or copy, deletes the local copy, and reloads from the server.
         - A second refusal within a minute stops instead of looping.
         - The client now stops a page that sends an oversized update (`too-large`). Before, the server's 1009 close made it resync and resend forever.
       - Split-and-retry is not built: the product owner closed it with recovery, which keeps the text, so nothing is lost (decision 0007).
9. **Partial mounting.**
   - Built to the design from PR 5, measured at 4× throttle against decision 0005's 400 ms target.
   - **Time box: 15 working days.** If it misses, M1 ships on the full mount, and decision 0005 is revisited and updated, as its "Revisit if" requires.
10. **Demo and acceptance.**
    - End-to-end tests in Chromium and WebKit against all three services and Postgres, in CI:
      - two browsers editing live;
      - an offline edit that merges;
      - a reload that opens instantly from the local copy;
      - every block type created through the interface.
    - First paint measured on a 5,000-block page.
    - A demo script in `docs/demos/`.
    - As built:
      - `apps/web/e2e/m1.spec.ts` runs against all three services on a fresh database, in Chromium and WebKit, in CI's `e2e` job.
      - Offline is simulated by cutting the sync socket as well as going offline. Playwright's offline mode leaves an open WebSocket working.
      - The offline reload test runs in Chromium only, because Playwright's WebKit doesn't run service workers.
      - The demo is [docs/demos/m1-editor.md](../demos/m1-editor.md).

**Testing approach.** ProseMirror in happy-dom is unreliable, and Playwright doesn't count toward coverage. So slash-menu filtering, the shortcuts table, block-id assignment and the save-state logic are pure modules tested in Vitest, and end-to-end tests cover their wiring. CI time is watched as the gate's fuzz and crash suites move into `apps/sync`.

The first demo comes after PR 5: pages with real structure, live between two browsers. After PR 6, partners can reach it.

## Acceptance (from the proposal)

- Every MVP block type can be created, edited and saved through the interface, and survives a reload and a server restart.
- Page bodies persist and compact. The spike's tests still pass in `apps/sync`.
- First paint is under 150 ms on a 5,000-block page, from the cached HTML.
- The usual repository checks and coverage pass.

## Risks

- **Partial mounting** is the largest and least certain item. It is last in the order, so it can't hold up the rest.
- **The temporary sign-in and page endpoints** could linger. The invite sign-in is scoped per workspace and refuses the development secret in production, and M2's plan must remove it.
- **Spike code quality.** The spike's server was built to answer questions, not to run for months. Promoting it in PR 3 includes a read-through for configuration, logging and shutdown.

## Decisions (2026-11-25)

1. Yes: a temporary sign-in and a small page list in `apps/server` until M2 brings real accounts and synced rows. Review turned the sign-in into invite links scoped to each partner's workspace, so a staging host is safe to share.
2. Yes: images by URL only in M1, with uploads after `apps/server` handles files. File blocks and link-card previews wait for the same server work.
3. Yes: partial mounting last, and M1 may ship on the full mount if it misses its time box.
