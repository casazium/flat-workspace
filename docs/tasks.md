# Week 0–2 tasks

From the Claude Code handoff in [research/proposal-v3.md](research/proposal-v3.md). Each task ends with tests passing, a clean license audit and clean-room check, and a decision record where a choice was made.

## Done

- [x] Scaffold the monorepo with pnpm, Turborepo, TypeScript and Vitest; CI workflow in `.github/workflows/ci.yml` (Playwright arrives with `apps/web`)
- [x] License audit: `pnpm license-audit` checks `pnpm licenses list --json` against the allowlist and fails CI on violations
- [x] Clean-room check: `pnpm clean-room` fails CI on Notion packages, the Notion API host or SDK, and Notion names in `apps/` or `packages/`
- [x] First block, property and view schemas in `packages/schema`
- [x] Testing policy: coverage thresholds in CI (90% lines, statements, functions; 85% branches) and `pnpm test-policy`, which requires positive and negative suites in every test file (decision record 0002)

## To do

- [x] **Spike A: editor (due at the week-2 gate). Decided: TipTap 3 on our own schema, decision record 0005.** TipTap 3 vs Lexical, both MIT, each with Yjs. TipTap's comments, history and DOCX export are paid Pro features: we build our own, and the license audit blocks `@tiptap-pro/*`.
  - **Pass/fail on a 5,000-block page**
    - First paint of the visible blocks from a cached render under 150 ms
    - Fully interactive under 400 ms
    - Keystroke latency measured at the top, middle and end of the page (reference: BlockNote measured about 32–40 ms at this size)
  - **Build**
    - [x] Define our own ProseMirror schema for every MVP block type in `packages/editor` (paragraph, headings, lists, to-dos, toggles, quotes, code, callouts, dividers, images and files, tables, page links, mentions, link cards). The schema is the stored format; neither editor's JSON is stored (see CLAUDE.md). Validation in `parseDoc`; decision record 0003.
    - [x] Generate a synthetic 5,000-block document that mixes all block types, written in-house (`generateDocument` in `packages/editor/src/fixtures.ts`, deterministic by seed)
    - [x] Load the generated document into a Yjs document through `y-prosemirror`, with validation on the way out (`packages/editor/src/yjs.ts`); Node timings in [spikes/spike-a-editor.md](spikes/spike-a-editor.md)
    - [x] Wire the document into TipTap 3 through its collaboration extension, with TipTap built from our schema (`spikes/editor-bench`)
    - [x] ~~Wire the same document into Lexical~~ Set aside: Lexical's Yjs bindings can't read our stored format (spike log, section 2)
    - [x] Sync through a local Hocuspocus server (`spikes/editor-bench/src/server.ts`)
    - [x] Build the fast-open path: paint cached HTML of the visible blocks first, then mount the editor
  - **Measure**
    - [x] Playwright benchmarks in Chromium and WebKit, plus Chromium at 4× CPU throttle (results in the spike log)
    - [x] Record first paint, time to interactive, per-phase timings, keystroke latency at three positions, and memory; 10 runs, median and p95
    - [x] Two and three browsers editing the same page through Hocuspocus: merges, simultaneous typing, late joiners, room isolation and carets (spike log, section 4)
  - **Assess the custom work**
    - [x] Comments, page history, slash menu, drag handles and block ids estimated in decision record 0005
  - **Decide**
    - [x] Decision record 0005 with the numbers, license check and choice
    - [x] Desktop meets the targets; phone-class CPUs don't with a full mount (about 450–580 ms to interactive at 4× throttle). Partial mounting is a condition of decision 0005 for M1
    - [x] `pnpm boundaries` in CI: only `packages/editor`, `apps/web` and `spikes/` may import `@tiptap/*`
- [x] **Spike B: row sync. Decided: PowerSync, self-hosted with Postgres storage, decision record 0006.** Zero dropped: it rejects writes after about a minute offline. PowerSync passes all seven scenarios on 10,000 rows (initial sync 145 ms, filter and sort 6 ms); results in [spikes/spike-b-row-sync.md](spikes/spike-b-row-sync.md).
  - [ ] Follow-up (M2): measure `@powersync/web` in Chromium and WebKit, including 4× CPU throttle
  - [ ] Follow-up (M2): scheduled compaction and defragmentation, and monitoring of operations per live row
- [x] **Spike C: page bodies. Decided: Hocuspocus with our own update log, compaction and incremental update gate, decision record 0007.** Invalid updates are rejected before they apply or broadcast (0.3 ms per keystroke on a 5,000-block page); 50 pages sync over one socket in about 53 ms; no committed edit lost under SIGKILL. Results in [spikes/spike-c-page-bodies.md](spikes/spike-c-page-bodies.md).
  - [ ] Follow-up (M1): presence (awareness) identity from the authenticated context, including for viewers
  - [ ] Follow-up (M1): user-visible recovery for a client with unresolvable local content; split-and-retry for offline edits over 8 MB
  - [ ] Follow-up (M1): re-anchor comments after a repair renames block ids
  - [ ] Follow-up (M1): measure page load in production (at the edge of its 100 ms target) and budget the gate's memory (doubles per loaded page)
- [x] **Open-format readers. Built in `packages/import`, decision record 0008.** Markdown folders with YAML front matter, HTML (parse5) and CSV (in-house RFC 4180 scanner) become one intermediate form, with every loss reported. First fidelity scores on in-house golden files: Markdown 0.85, HTML 0.72, CSV 0.83; CSV column types correct in 45 of 45 files. Run `pnpm --filter @workspace/import fidelity`. Design and reviews: [design/open-format-readers.md](design/open-format-readers.md).
  - [ ] Follow-up (M4): ZIP upload, preview and column-type confirmation UI, writing through the sync path, attachment upload
  - [ ] Follow-up (M4): grouped numbers, currency, slash dates and null tokens (kept as text with candidates until the confirmation UI exists)
  - [ ] Follow-up (M4): re-import merging with stable block ids
  - [ ] Follow-up: our own round-trip format, once the exporter exists
- [x] **Formula grammar.** From the OASIS OpenFormula spec (ODF 1.3 Part 4), with 60 test formulas covering math, text, dates, logic and property references. Built in `packages/formula`; see [docs/design/formula-grammar.md](design/formula-grammar.md) and decision 0009.
  - [x] Before M3: independent review and approval of [the evaluator semantics](design/formula-semantics.md), including its four product decisions (approved 2026-11-23)
  - [x] M3a: build the evaluator from [the plan](design/formula-evaluator-plan.md), including expected values for the corpus (done 2026-11-25; demo in [demos/m3a-formula-evaluator.md](demos/m3a-formula-evaluator.md))
  - [ ] Later, when a database view exists: the [warm-pass redesign](design/formula-warm-pass.md), stage A, starting with its measurement
  - [x] Before M3a ships: product owner's Unicode-3.0 approval and [its decision record](decisions/0010-unicode-data.md)
  - [x] Before M3a ships: merge the pinned Unicode 18.0.0 tables with their license notice (in PR 4)
  - [ ] Follow-up (M2): formula write endpoint, one-definition-per-property constraints, per-operation conflict results, tombstones and id remapping
- [ ] **iOS install test.** Home Screen install, `persist()` granted, IndexedDB survives 8 days without use.
- [ ] **Staging** with seeded demo data (M1 plan, PR 6). Going to the product owner's Coolify server with [deploy/coolify](../deploy/coolify/README.md) (checked locally); [deploy/staging](../deploy/staging/README.md) is the plain-VM option ([decision 0015](decisions/0015-staging-host.md)). Open until it runs there.
- [ ] **M1: the editor app** (steps 1–10 built; open: staging on Coolify), from [the plan](design/m1-editor.md). Done so far: decision 0014; the TipTap wrapper moved into `packages/editor`; `apps/sync` promoted from spike C with shared migrations (`packages/db`), tokens (`packages/tokens`), workspace access, first-open bodies and presence identity from the token; `apps/server` with invite sign-in per workspace (members, invites and sessions in migration 0003), sync tokens, and the page list (list, create, rename, trash and restore); the editor page in `apps/web` (sidebar, invite sign-in, editor through `apps/sync` with a saved indicator, block ids, Markdown shortcuts; [demo](demos/m1-editor.md)) and the [partial-mounting design](design/partial-mounting.md); the staging stack ([deploy/staging](../deploy/staging/README.md)); the editing interface (keyboard, slash menu, to-dos, toggles, tables, callouts, images by URL, drag handles, link cards, page links and mentions); offline (app shell, local page copies, first paint, offline workspace, and recovery that keeps refused text). Split-and-retry for offline edits over 8 MB is closed with recovery (decision 0007). Partial mounting is on in the app: after a fix for a quadratic cost in its decorations, a 5,000-block page is interactive in 330 ms at a 4× throttle, against 432 ms for the full mount, and typing is faster with it on ([progress](design/partial-mounting.md#progress-2026-11-26)).
- [ ] **M2: sync, auth and permissions,** from [the plan](design/m2-sync.md) (approved 2026-12-06, with [its research](research/m2-open-questions.md)). Fourteen pull requests; read-only links are cut first if it runs long.
  - [x] PR 1: `@powersync/web` measured in Chromium and WebKit, including 4× CPU throttle ([spike log, section 7](spikes/spike-b-row-sync.md); [decision 0017](decisions/0017-powersync-web-client.md))
  - [x] PR 2: the write contract and the guest model, proven in `spikes/row-sync` ([spike log, section 8](spikes/spike-b-row-sync.md)). Caps from it: 20,000 `guest_page` rows per change, 10,000 pages per guest, 500 workspaces per user; streams cost one parameter result per workspace; bucket defragmentation joins compaction
  - [x] PR 3: [decision record 0018](decisions/0018-m2-dependencies-and-providers.md): Better Auth 1.7.29 and its configuration, the PowerSync image pinned by digest, fast-check, and Postmark for mail (compared with Resend)
  - [x] PR 4: `packages/access`: the role table, member visibility for guests, the Private section, read-only link access, every access change's authorization and effect, and the incremental guest-table update, checked against an independent oracle by a fast-check property test that is shown to catch six broken variants. It also settles two rules from [further research](research/m2-links-and-private-moves.md): links end with their creator's membership unless an admin keeps them, and only a page's creator can move it into Private
  - [x] PR 5a: accounts on the server: Better Auth 1.7.29 behind an allowlist of its routes, sign-in codes by mail (Postmark, or a file in development), invites with roles redeemed by accounts, `profile` and `workspace_member`, M1's page routes for an account's workspace, `--role` on the admin CLI, and the weekly advisory check. Its source read-through added eight settings to [decision 0018](decisions/0018-m2-dependencies-and-providers.md#addendum-pr-5s-read-through-2026-12-07). M1's invite sign-in still runs the web app
  - [x] PR 5b: the web app on accounts: sign-in by emailed code, joining by invite (with a name the first time, and without a new code when already signed in), the workspace opened by `x-workspace-id` (the last one opened on the device, else the first), and end-to-end tests that read codes from the development mail file. M1's invite sign-in stays on the server until PR 13
  - [x] PR 6a: page bodies under the new rules. Sync tokens name only the user; `apps/sync` asks `packages/access` per page, from the user's membership and role (owners, admins and members edit; guests get nothing until sharing in PR 8; removed members and strangers are refused). A view-only connection that tries to change a page is closed by the gate, and presence is refused from connections without a user. The demo seed writes bodies straight into Postgres after the gate's whole-document check, and the deploy guides now make owner invites and need Postmark for sign-in
  - [x] PR 6b: access changes reach open pages. `apps/server` sends a Postgres `NOTIFY` (`fw_access`) in the transaction that changes access (trash, for now); `apps/sync` listens on a connection of its own, re-checks the connections a notice names, and closes them with 4403 when access is gone or 4430 when it moves between view and edit. A message waits for any check in flight, and the listener re-checks everything after reconnecting. The web editor reopens at the new level, shows "View only" without editing, and offers back text that wasn't saved. Presence is kept from connections without a user by a filter on Hocuspocus's outgoing messages, so read-only links (PR 12) can stay live
  - [x] PR 7: Google sign-in. "Continue with Google" when the server has a Google client (`GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`); an existing account joins Google only when both addresses are verified, and a new one only while joining by invite, which survives the round trip. No Google token is kept. [deploy/sign-in.md](../deploy/sign-in.md) sets up Postmark's domain records and the Google client for staging
  - [x] PR 8a: page writes. `POST /api/sync/upload` takes PowerSync's queued row changes for pages, from members and from guests through their own guest rows: one result per operation, a ledger so retries don't apply twice, expiry after 30 days, the workspace access lock, and the guest table kept equal to the oracle within its caps. Pages gain a section (workspace or Private), an owner and a creator; Private pages open for their owner alone in `apps/sync`, and M1's REST routes skip them ([decision 0020](decisions/0020-upload-in-memory.md))
  - [x] PR 8b: shares, roles and removals through the endpoint. Shares and memberships are uploaded rows; a removal revokes the person's read-only links except those an owner or admin keeps (the links table arrives); `apps/sync` is told whose access changed; and M1's REST page writes keep the guest table current under the access lock ([decision 0021](decisions/0021-shares-and-members-writes.md))
  - [x] PR 8c: guests in. Owners and admins invite guests, who get a sync token, the members they may see and the upload endpoint (M1's page routes stay closed to them until 10a); a join takes the workspace's access lock and gives a returning guest their kept shares' pages back; removed members' Private pages are deleted daily after 30 days; and a concurrent property test runs every writer in racing pairs against the oracle ([decision 0022](decisions/0022-guests-in.md)). The 500-workspace cap was already in 5a
  - [x] PR 9a: PowerSync's streams for the real schema (`powersync/`), with a membership-driven flag that keeps a removed member's Private pages off their devices; the `powersync` publication and a read-only replication role; `POST /api/powersync/token` with its own audience; the product's PowerSync service (`powersync-app`) in the compose file, started after migrating in CI; and tests with real clients against the real service ([decision 0023](decisions/0023-powersync-streams.md))
  - [ ] PR 9b: the `/powersync` route in Caddy, Coolify and Vite, with the WebAssembly content security policy; PowerSync and the replication role's login in `deploy/staging` and `deploy/coolify`; the end-to-end CI job on the compose file
  - [ ] PR 9c: scheduled compaction and defragmentation, their metric on the health endpoint, and the churn test
  - [ ] Staging: set up Postmark and Google as [deploy/sign-in.md](../deploy/sign-in.md) says, and do its checks by hand (codes reach Gmail and Microsoft 365 with SPF, DKIM and DMARC passing; the five Google cases)
- [ ] **Non-code week-0 items:** counsel on the clean-room policy and trademark search; 10 design-partner interviews.

## After the beta

- [ ] **Spike D: desktop shell.** Tauri vs Electron (both MIT). Wrap the web app in each and run the offline-cache tests (cached pages and databases survive restarts; offline edits merge on reconnect) and the 5,000-block editor test on macOS, Windows and Linux. Tauri uses the system web engine (WebKit on macOS and Linux, where our storage risks are); Electron bundles Chromium and can use native SQLite through Node. Pick Tauri if WebKit storage proves reliable, Electron if not. Record installer size, memory use and auto-update support. Decision record.
