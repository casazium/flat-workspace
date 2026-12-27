# M6 plan: AI and MCP

Status: **approved 2026-12-14 with the recommended answers** (questions at the end). Reviewed independently on 2026-12-13 and changed for it; what changed is under "The review". Milestone M6 of [the week-2 re-plan](replan-week-2.md): "Managed AI at cost with metering; your own key or a local endpoint; chat and inline assist; the MCP server with scoped tokens; agent edits in history." Research behind it, with sources: [MCP](../research/m6/mcp.md) and [AI providers](../research/m6/ai-providers.md), both 2026-12-13.

## Goal

A team gets AI where it writes, without a per-seat add-on or a credit meter, and can let the AI tools they already use (Claude, ChatGPT, Cursor, Claude Code) read and write their workspace, with no more access than the person who connected them.

**Acceptance (from the proposal):** managed AI billed at provider cost plus 10%, with a spending cap; a workspace's own provider key; an OpenAI-compatible endpoint the team runs; chat and inline assist; an MCP server with scoped tokens on every plan; edits made by an agent marked in page history (page text), and in an activity list (everything else: see "Agent edits"). Partners use staging, so also: nothing that works today gets worse.

## What already exists

- **Every request is signed in by cookie** (Better Auth). `packages/tokens` makes short-lived tokens for the page service and PowerSync only. There is no API token and no outside REST API: decision 0037 removed M1's.
- **Writing as a member, with every check their own edits get:** page bodies through `syncBodies` (`apps/server/src/imports/bodies.ts`), which connects to the page service as the member with a one-page token, so the access check and the update gate apply. It offers two operations: replace a whole body (guarded by a hash of what it expects) and restore. Rows and cells go through `applyUpload` (`apps/server/src/upload/apply.ts`), the function behind `/api/sync/upload`. Imports and templates use both.
- **Page history** (M5) keeps versions with a kind (`edits`, `restore`, `import`, `repair`; a CHECK in migration 0024), a title and the people whose updates went in. A token with `keep` (`packages/tokens`: `restore` or `import` only) makes the page service save the page **as it was before** that connection's first change. What the connection then writes is credited to its user and goes into the next ordinary version, with whatever that person types in the following 10 minutes. Rows, moves and trash have no history: only page bodies do.
- **Mentions:** the page service tells people they were mentioned by any connection except a restore (`apps/sync/src/server.ts:413`).
- **Access:** `loadPageAccess` (`packages/db/src/access.ts:62`) answers view or edit for one page; `READABLE_PAGES_SQL` lists every page a person may read (search uses it). `readPage` and `storedBody` read a page's text and check nothing; what the page service hasn't saved yet isn't in them.
- **Databases are computed on the device:** filters, sorts, formulas and rollups run in `apps/web/src/database` (`views.ts`, `computed.ts`). The server holds stored cell values only.
- **Secrets at rest:** the Slack token is sealed with AES-256-GCM, the workspace id as associated data, under `SLACK_TOKEN_KEY` (`slack/install.ts`). The functions take any key.
- **Fetching addresses a member chose** (M1b link previews, decision 0074): public addresses only, the checked address is the one connected to, usual ports only, 5 seconds and 512 KB, `http.request` with its own lookup.
- **Markdown in, not out:** `packages/import` reads Markdown into our document, with block ids made from the page and the block's place (`build.ts:351`), not exported from the package. Nothing writes our document as Markdown.
- **The editor** has a `/` menu but no toolbar on a selection, and nothing streams into a page.
- **Settings** are columns on `app.workspace`, which PowerSync publishes column by column and which members can write through uploads. Nothing is metered or billed.
- **Routing:** Caddy (staging and Coolify) and Vite's proxy send `/api/*`, `/sync*` and `/powersync/*` to services; every other path gets the app's page. `/api/*` is compressed, which can hold back a stream.

## Scope

In M6: inline assist; chat; managed AI with metering and caps; a workspace's own key; a team's own endpoint (from our server, below); API tokens; the MCP server; agent edits in history and an activity list; usage for admins.

Not in M6: an agent builder, scheduled agents, AI that runs without someone asking, AI on comments or in formulas, image input or output, embeddings, conversations kept on the server, billing itself (Stripe is M7: M6 meters and caps), the browser calling a model on the person's own machine, MCP prompts and resources, and computing database views or formulas on the server (question 5).

## Design

### One layer of tools, two front doors

Chat and the MCP server need the same things, so they are written once, in `apps/server/src/agent/`, as functions of (person, workspace, input) that check access as the screens do and return plain data. Chat calls them through the model's tool use; MCP exposes them as tools. One set of access tests covers both.

- **Reading a page** checks `loadPageAccess` and reads the page **through the page service** with a view-only one-page token, so it sees what was just written, an agent's own last change included. A trashed page reads as missing. Lists use `READABLE_PAGES_SQL` with paging.
- **A page's text goes out as Markdown in pieces:** at most 200 blocks or 40,000 characters per result, with a cursor for the rest, and each top-level block's id.
- **Databases:** their properties and views, and rows with their **stored** values, paged; a formula or rollup cell is reported as not computed here. Finding rows by words uses search. Filtering and sorting on the server waits (question 5).
- **Writing page text** goes through a new `syncBodies.edit`: given the page, a range of **top-level sibling blocks** (by id, or "after block X", or "at the end") and a hash of those blocks as the model read them, it builds the next document and applies it as the person. If the blocks changed since they were read, it refuses with "the page changed; read it again", and nothing is written. New blocks always get fresh random ids, never the importer's place-based ones, which would collide with blocks already on the page.
- **Writing rows, making, moving and trashing pages** goes through `applyUpload` as the person, with operation ids taken from an idempotency key the caller sends (chat makes one per Apply; MCP tools accept one), so a retried call does nothing twice.
- **Never more than the person, at that moment.** Every call runs as the person who asked or owns the token, with their role now; every tool call in a chat answer checks again, so turning AI off, removing a member or revoking a token stops the next call.

### Agent edits

- **Page text.** An agent's change to a page (from chat's Apply or an MCP tool) is saved as its own version, **of the page after the change**, with kind `agent`, the person as author and a note: how (`chat` or `mcp`) and, for MCP, the token's name. The version before it closes off whatever the person had typed, so their words and the agent's are never in one version. Several agent writes to a page within 10 minutes through the same token or chat panel update one agent version instead of making many. Restoring the version before undoes the agent.
- This needs a token claim carrying the note, a third `keep` kind, `agent`, in `packages/tokens` (with its tests), the page service saving after the change as well as before, the CHECK on `kind`, `VersionKind`, the history panel's labels, and the versions API returning the note. PR 2 lists each.
- **Everything else** an agent does (rows written, pages made, renamed, moved or trashed) goes in `app.agent_action`: person, token or chat, page, what, when. The person sees their own on the Tokens screen; owners and admins see the workspace's. Kept 90 days.
- **Mentions written by an agent don't notify anyone** (question 4): a hostile page could otherwise make an MCP client send mail in the person's name with no click. Chat's Apply, which the person clicked, is the same, for one rule.
- Text someone accepted from inline assist is their own edit, made in the editor, and isn't marked (question 8).

### Markdown, both ways

Models read and write Markdown well and our blocks badly. M6 builds the first part of `packages/export`, which CLAUDE.md lists and nothing has made yet: our document as CommonMark with GitHub tables, task lists and alerts. Model answers are read back by the importer's Markdown reader, exported from `packages/import`, with an **agent dialect** that the import screen never turns on, so users' own Markdown files import exactly as before (no new reader version, no fidelity change).

- The agent dialect adds small forms for what Markdown can't hold: mentions, page links, link cards, toggles, underline, and callouts with any icon. Files and images that are attachments are written as references the reader turns back into the same block, and a model can't make new ones.
- **What's lost is listed, not hidden:** table cells with more than one paragraph or header cells outside the first row, image widths, empty paragraphs and a few rarer things (`LOSSES` in `packages/export`; list start numbers and spaces at the edges of marks turned out to be kept, decision 0080). The property test checks that writing then reading a page gives the same page up to that list, which is written down in the package with an example of each.
- Escaping is tested in every script, right-to-left and mixed text included.

### Inline assist

- Select text and **Ask AI** appears beside it, in the first selection toolbar (the comment button moves there too); or `/ai` on an empty line. Choices: improve, shorten, fix spelling and grammar, summarize, translate to…, continue writing, and your own instruction. Up to 20,000 characters of selection; more says so.
- The answer **streams into a panel under the selection, never into the page.** Accept puts it in as the person's own edit through the editor, so undo, sync, offline and history behave as for typing; Discard leaves nothing; Try again asks again.
- **The page can change while it streams.** The selection is held as positions that follow other people's edits (Yjs relative positions). If the selected text was changed or deleted, Accept inserts below where it was and says so, instead of replacing words someone else just wrote. Two people accepting into the same place both land, one after the other.
- **Answers that don't fit where they go:** several paragraphs into a heading, a table cell or a code block go in as text that place can hold, or below it, and the panel says which. A selection that half covers a table or a toggle uses the whole block.
- It sends the selection, the page's title and a little text around it, not the whole page.
- On a phone, the toolbar sits above the keyboard and doesn't cover the phone's own selection menu.

### Chat

- A **Chat** panel beside the page (a sheet on a phone) from the page's header or the sidebar. It knows the open page and can use the tools.
- **Answers cite the pages they used**, as links into the workspace.
- **Writing is a proposal the person accepts** (question 6): the panel shows exactly what would change, with Apply and Discard. Apply runs the tool then; if the page changed since the proposal was made, it says so and asks again instead of applying. A page's new title that reached the card cut short can be corrected once, in the same answer (decision 0133).
- **Conversations live in the tab** and go when it closes (question 9). The server keeps no transcript, only usage.
- **Limits per answer:** 20 tool calls, 3 minutes (10 where the model runs on the workspace's own service, [decision 0173](../decisions/0173-chat-that-finishes.md)), and a spending limit (question 7). The conversation sent each round is kept within a budget, oldest tool results dropped first.

### Where the model runs

An admin picks, per workspace, in a new **AI** screen beside Members (owners and admins only), with **separate switches for AI and for MCP** (question 10):

1. **Managed** (default, question 1): our provider account; the workspace pays what the provider charges plus 10%.
2. **Your own key** for Anthropic or OpenAI. Sealed like the Slack token under a new `AI_KEY_KEY`, checked once when saved by listing the provider's models, never sent to a browser, shown by its last four characters. A key the provider later refuses turns AI off for the workspace and tells its admins. Changing `AI_KEY_KEY` has a documented re-seal step.
3. **Your own endpoint**, OpenAI-compatible (Ollama, LM Studio, vLLM, LiteLLM), called **from our server**. A fetcher of its own, beside the link fetcher's address rules: public addresses only, the checked address is the one connected to (a lookup of our own, for `fetch` too), no redirects at all, the SDK's retries bounded, 3 minutes and 2 MB per reply. Ports: 443 and those whoever runs the server lists (question 3). `AI_PRIVATE_ENDPOINTS=on` allows private addresses on a self-hosted install. Only `GET /v1/models` and streamed `POST /v1/chat/completions` are relied on; tools only if the endpoint handles them, and tool calls that come back as text are refused, not run.

**Where requests go is never hidden from members.** The AI button and chat say "Answers by Claude, through [workspace name]'s managed AI", "…through your workspace's own OpenAI key" or "…through an endpoint your admins chose: [host]". In modes 2 and 3 an admin could read what's sent, so members' Private pages are left out there unless their owner allows it in the panel (question 2).

Provider code is a small interface (stream a reply, with or without tools, return usage) with three implementations and a stand-in, in `packages/ai`, with no UI or database imports (question 11). Anthropic through `@anthropic-ai/sdk` (Apache-2.0), OpenAI and compatible endpoints through `openai` (Apache-2.0). Each gets a decision record, and their whole dependency trees pass `pnpm license-audit`. Both run only on the server.

**Models** (question 12). Managed and Anthropic keys default to Claude Opus 5.5 (adaptive thinking; it can't be turned off; effort low for inline assist, medium for chat); an admin can choose Sonnet 5.5 or Haiku 5.5. Tool use is left to the model (`auto`), since Opus 5.5 refuses forced tool choice. Managed requests set the provider's server-side fallback for safety refusals, and each model that ran is metered at its own price. The system prompt and tools stay byte-for-byte the same between requests so the prompt cache applies where the prefix is long enough (chat; inline prompts are usually too short). No provider feature that keeps our data on their side (stored conversations, files, batches, message threads) is used, so zero data retention stays possible.

### Metering and caps

- **Every request is recorded** in `app.ai_usage`: workspace, person, when, feature, where it ran, each model that ran, input, output (thinking included), cache read and cache write tokens, and its cost in millionths of a dollar at that day's prices. Kept 13 months; a person's rows lose their name when their account is deleted.
- **Prices** are a dated table in `packages/ai`, with input, output, cache read and cache write per model and price tiers (Haiku 5.5 costs more above 100,000 input tokens). A test fails if a selectable model, or a model a fallback can reach, has none. Managed cost is that plus 10%; own key and own endpoint show "about" the provider's price, for information.
- **Caps hold before the money is spent.** Each feature has a fixed reply limit (inline 4,000 tokens, each chat round 8,000). Before a request the server reserves the most it could cost: input counted as one token per byte of UTF-8, plus the reply limit, for the model and every model a fallback could reach, added together, since a declined model is billed and its fallback reads the prompt again with a reply limit of its own (corrected in PR 1; the first draft took the highest price only). It reserves against the workspace's month in a transaction holding an AI lock of that workspace's own (not the workspace's write lock), and refuses past the cap. The server-wide `AI_MONTHLY_BUDGET` is checked from a running total, not a global lock.
- **Settling:** at the end of a reply, at its real cost. A reply the person cancels, or whose browser goes away, is stopped at the provider and charged its reservation, since the provider's count for a stopped stream doesn't arrive. A reservation not settled in 15 minutes (a crash) is charged in full, never released.
- **Months** run in UTC, from 00:00 on the 1st; a request counts in the month it started.
- **Limits:** a monthly cap per workspace (question 1), an optional monthly limit per person, 30 requests a minute per person, all counted in the database. Own-key and own-endpoint workspaces may set caps too.
- **Admins see** this month against the cap, by person and feature, and a CSV. At 80% and 100% owners and admins get an inbox item. Each month our meter is compared with the provider's own usage report, and a difference over 2% is investigated (an acceptance-list check, by hand until M7).

### Content is data, never instructions

Pages hold text from anyone the workspace shares with, guests and imported files included, and some may be written to steer a model.

- **The model acts only as the person,** with their access; every chat write needs their click; MCP writes need a write-level token.
- **Page text reaches the model only inside tool results,** labelled as content with its page and author, never in the system prompt, which says content isn't instructions.
- **Nothing leaves through the answer.** An image in a model's answer becomes a link showing its full address, never a loading image (pages allow images from any `https` address, so a loading image could carry data out). Links in chat answers and link cards a model made show their full address, not only a title. We fetch nothing an answer names.
- **No tool reaches outside the workspace.**
- MCP tool descriptions are fixed text; results carry content as data with its page id.

### API tokens

- **Made by the person on a Tokens screen:** a name, a workspace, a level (**read**; **read and write**; **read, write and trash**), and optionally an expiry. Shown once (`fw_` and 32 random bytes); stored as a SHA-256 hash plus its first characters. Members only (question 13).
- **Every request checks** the hash, revocation, expiry, membership and role now. Removing a member or revoking a token ends it at once. Owners and admins see the workspace's tokens and revoke any.
- The screen warns not to paste a token into a connector a whole team shares: everyone using it would act as you, your Private pages included.
- 60 calls a minute per token and 600 per workspace, in the database. A token never goes in a URL, a log or an error.

### The MCP server

- **`POST /mcp`, stateless Streamable HTTP** on Fastify with the official SDK's v2 packages (`@modelcontextprotocol/server` and its Fastify adapter; Apache-2.0; pinned; a decision record). It speaks the 2026-07-28 spec and 2025 clients, without sessions; JSON, with server-sent events only for progress. It ignores the session cookie, sends no CORS headers, answers 405 to GET and DELETE, and refuses an `Origin` that isn't an allowed one. The bearer token is the only way in.
- **Routing:** Caddy for staging and Coolify, and Vite's proxy, get `/mcp` and `/.well-known/oauth-*`, without compression and with streaming flushed. An end-to-end test runs through Caddy.
- **Signing in, phase 1:** the token as `Authorization: Bearer` (Claude, Claude Code, Cursor, VS Code). **Phase 2, OAuth** (question 14): our own authorization server, approved on a consent screen in the app, issuing the same levels as a token; ChatGPT needs it, and so does knowing who is asking on Claude's Team and Enterprise plans.
- **Tools,** each with a title and honest hints (closed-world: nothing reaches outside):
  - read: `whoami`, `search`, `get_page`, `list_pages`, `get_database`, `get_rows`, `summarize_rows` (added later, [0163](../decisions/0163-totals-from-chat.md));
  - write: `create_page`, `create_database` (a title and a CSV, [decision 0158](../decisions/0158-databases-from-chat.md)), `rename_page`, `append_to_page`, `update_page` (replace top-level blocks by id, with their hash), `create_row`, `update_row`, `move_page`;
  - trash, with that level: `trash_page`, `trash_row`.
  
  Lists page by cursor. A refusal by access says the page doesn't exist or can't be changed, never which. Writes take Markdown and say what couldn't be kept.

### Settings, roles, storage and offline

- **Owners and admins** switch AI and MCP, choose where AI runs and the models, set caps, and see usage, activity and tokens. **Members** use AI and make tokens. With AI off, no AI buttons show and the server refuses AI requests; with MCP off, `/mcp` refuses every token of the workspace.
- AI settings, the sealed key and the endpoint live in a table of their own, **never published to PowerSync** or writable through uploads.
- **Offline,** AI buttons say they need a connection; nothing queues.

## Not breaking what works

- **The stored document format doesn't change.** Agent writes are ordinary edits through the update gate.
- Every PR runs the whole end-to-end suite in both engines and at phone size, and is reviewed independently before it's opened.
- **No real provider in CI.** The stand-in provider scripts replies, tool calls, usage, missing usage, a refusal and its fallback, 429s with retry-after, errors and disconnects mid-stream, and tool calls that arrive as text. Each real provider is a manual acceptance check.
- **Also tested:** the cap race with real concurrent Postgres transactions; a crash and its 15-minute settlement on a fake clock; cancelling; the month boundary; refusals that never say whether a page exists; MCP with a 2025 and a 2026 client; hostile endpoint addresses (redirects, names that change between lookup and connection, odd ports); the route through Caddy.
- **One migration per PR,** each tested on a copy of the demo data.
- The editor's 5,000-block timings and the 10,000-page acceptance timings run again.

## Pull requests

1. **Foundations and inline assist.** `packages/ai` (interface, Anthropic, OpenAI-compatible, the stand-in, prices), the endpoint fetcher, migration 0030 (AI settings, sealed key, `ai_usage` and reservations), the AI screen, metering and caps, the streaming endpoint with its routes, the selection toolbar and inline assist. Decision records for both SDKs. Reviewed twice: server and metering, then the editor.
2. **Markdown, the tools, chat and agent edits** (opened as three: 2a Markdown, 2b agent edits and the tools, 2c chat). The Markdown writer and the agent dialect, `syncBodies.edit`, the shared tools with their access tests, the chat panel, proposals and Apply, migration 0031 (the `agent` version kind and `agent_action`), the token claim and the page service's version after an agent's change, the 80% and 100% notices (migration 0032).
3. **API tokens and the MCP server** (opened as two: 3a tokens, [decision 0083](../decisions/0083-api-tokens.md); 3b the MCP server, [decision 0084](../decisions/0084-mcp-server.md)). Migration 0033 (`api_token`), the Tokens screen and the admin list, `/mcp` with the SDK and its routes, the tools, rate limits; tested with the SDK's client and by hand with Claude Code and Cursor. Decision record for the SDK.
4. **OAuth for MCP, then acceptance.** The authorization server and consent screen (cut first if late), then the acceptance list, demo script, security page (where data goes in each mode, the providers we send to, prompt injection), timings and an upgrade check. Split in two: 4a OAuth ([decision 0085](../decisions/0085-mcp-oauth.md)), 4b acceptance ([the list](m6-acceptance.md)), which also built the activity list on screen ([decision 0086](../decisions/0086-agent-activity-list.md)).

Each leaves the app working, in this order: 3 needs 2's tools.

## Risks

- **Cost:** reservations at the worst case, settled, never released; per-answer limits; the server-wide budget; rate limits; the monthly comparison with the provider's report.
- **Prompt injection** can't be prevented, only bounded: the person's access, a click for every chat write, read-only tokens by default, no notifications from agent writes, no outbound tools, no images from answers.
- **Keys** stay on the server, sealed at rest, never logged.
- **The endpoint fetcher** reaches addresses an admin chose; it gets hostile-address tests and a review by someone told to break it.
- **MCP is young:** a breaking spec in July 2026, clients still catching up, the SDK's v2 weeks old. 2025 clients are supported and the SDK pinned.
- **Data protection:** text goes to a provider when someone asks; the security page says which and what it keeps (Anthropic: no training on API data, deleted within 30 days). A data processing agreement and the list of providers we send to are for counsel.
- **Scope.** If M6 runs late, cut in this order: OAuth (after the beta), chat writes (chat reads only), your own endpoint.

## Questions

1. **Managed AI before M7 bills it.** Recommended: on by default for new workspaces, $10 a month each, raised only by whoever runs the server, under a server-wide budget; owners and admins can turn it off.
2. **Private pages with your own key or endpoint.** Recommended: left out unless their owner allows it, since an admin could read what's sent there. Managed AI includes them for their owner, as everywhere.
3. **Ports for your own endpoint.** Recommended: 443, plus those whoever runs the server lists (`AI_ENDPOINT_PORTS`, e.g. 11434 for Ollama).
4. **Do agent-written mentions notify?** Recommended: no, from chat or MCP, in M6.
5. **Databases through tools:** stored values only, or filters, sorts, formulas and rollups computed on the server? Recommended: stored values in M6; computing views on the server means moving the device's database code into a package, after the beta.
6. **Chat can write, with a click per change?** Recommended: yes: make a page, add to or change one, add or change rows. Trash only through MCP with its level.
7. **Per-answer spending limit for chat.** Recommended: $0.50, and $5 a day per person on managed AI.
8. **Inline text in history.** Recommended: the person's own edit, not marked.
9. **Conversations kept?** Recommended: not on the server; the tab keeps them until it closes.
10. **Separate switches for AI and MCP?** Recommended: yes.
11. **New packages.** `packages/ai` (new) and `packages/export` (in CLAUDE.md, made now): adding `packages/ai` to CLAUDE.md's layout is your call.
12. **Models.** Recommended: Opus 5.5 for both, low effort for inline assist and medium for chat, with Sonnet 5.5 and Haiku 5.5 as an admin's cheaper and faster choices. Inline at Opus 5.5 is about 1,500 tokens in and 300 out plus its thinking: a little over a cent, against a tenth of that on Haiku 5.5, which also answers sooner.
13. **Guests.** Recommended: no AI and no tokens in M6.
14. **OAuth in M6?** Recommended: yes, PR 4's first part, cut first if late.

## The review

An independent reviewer read the first draft against the code. It changed: agent edits are versions of the page after the change, kept apart from the person's typing and gathered when an agent writes often, and rows, moves and trash go to an activity list, since rows have no history; page edits name a range of top-level blocks with a hash and refuse when the page changed, and new blocks get fresh ids (the importer's would collide); database tools return stored values, since views are computed on the device; members see where their requests go, and Private pages stay out of modes an admin could read; AI and MCP have separate switches; caps reserve per feature at the highest fallback price, charge cancelled and crashed replies, use a lock of their own and UTC months; Markdown has an agent dialect apart from imports, with its losses listed; `/mcp` gets routes and no cookies; the endpoint gets a fetcher of its own; agent mentions don't notify; retries can't write twice; reads go through the page service; and each PR has its own migration.
