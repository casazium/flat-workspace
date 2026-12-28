# 0079: AI settings, metering and the endpoint fetcher

- Status: accepted
- Date: 2026-12-13
- Evidence: `packages/db/migrations/0030_ai.sql`; `apps/server/src/ai/settings.ts`, `meter.ts`, `endpoint.ts`, `route.ts`, `apps/server/src/seal.ts`, `config.ts` (`readAi`); `packages/access` (`useAi`, `manageAi`); `packages/ai/src/prices.ts`; `apps/web/src/ai/AiScreen.tsx`, `InlineAssist.tsx`; `packages/editor/src/tiptap/assist.ts`; `deploy/staging/Caddyfile`
- Plan: [M6](../design/m6-ai-mcp.md), PR 1 ("Foundations and inline assist"), questions 1, 2, 3, 5 and 6

## Context

PR 1 lets members ask AI to rewrite, shorten, fix, summarize, translate or continue the text they select. Admins choose where requests go and what they may cost. AI is sold at cost, so every request is metered, and a cap must hold before the money is spent, not after.

## Decision: settings, roles and storage

- **Members and up use AI; guests don't** (`useAi`). **Owners and admins manage it** (`manageAi`): the switch, where it runs, the model, the caps and the month's usage. Everything is checked on the server.
- **Four tables, none synced to a device:**
  - `app.ai_setting`, a workspace's choices (no row means the defaults);
  - `app.ai_person_setting`, a person's consent for their Private pages;
  - `app.ai_usage`, one row for each request;
  - `app.ai_month_total`, the server's spending for each month.

  None of them is in the PowerSync publication or a table uploads write, so a device never holds a key, an endpoint or anyone's usage.
- **New workspaces start with managed AI on** (question 1). Workspaces that existed before the migration didn't choose it, so the migration writes them a row with AI off until an owner or admin turns it on.
- **Where it runs:** managed (our Anthropic account, `AI_ANTHROPIC_KEY`), the workspace's own Anthropic or OpenAI key, or its own OpenAI-compatible endpoint (decisions 0077 and 0078).
  - A key is checked with the provider before it's saved, and the models it offers are listed.
  - Going back to managed forgets the key, after the admin confirms.
  - Managed is offered only where the server has a managed key, and own keys only where it has `AI_KEY_KEY`.
- **A workspace's own key is sealed** with AES-256-GCM under `AI_KEY_KEY`, which isn't in the database (`seal.ts`, shared with Slack's token from decision 0069).
  - The workspace's id and the key's use are authenticated with it, so a sealed key copied to another row doesn't open.
  - Only its last four characters are kept in the clear, to show.
  - A key the provider stops taking is marked broken (only the key that failed: one saved meanwhile isn't); AI stops answering in that workspace, and admins are told to save another. A key that no longer opens, because `AI_KEY_KEY` changed, is told as broken too.
  - Saving or forgetting a key takes the same settings lock as other changes, so two admins' changes never undo each other.
- **Private pages under a workspace's own key or endpoint** (question 2): there, an admin could read what is sent, so a person's Private pages are refused until that person allows it once, in the panel. Under managed AI nobody in the workspace can read requests, so nothing is asked.
- **Only people who can edit a page use AI on it,** since its only result is an edit. The same "page not found" answers for a page that doesn't exist, one in another workspace and one the person can't see.

## Decision: metering and caps

- **Reserve first, settle after.** Before a request is sent, a row is written reserved at the most it could cost (`worstCase`):
  - the prompt's bytes, counted as tokens, plus the reply's whole token limit;
  - for the model and its fallback together: a model that declines is billed for what it wrote, and its fallback reads the prompt again and has the whole reply limit of its own.

  The reservation and the cap check happen in one transaction.
- **Locks:** the transaction holds an advisory lock for the person and one for the workspace, always in that order. They are AI locks of their own, never the workspace's write lock.
- **When the reply ends**, the row is settled at its real cost, from the usage the provider reported for each model that worked on it.
  - A reply that was cancelled, or whose usage wasn't given, is charged its reservation.
  - So is one not settled within fifteen minutes (ten until [decision 0173](0173-chat-that-finishes.md)): the server that sent it went away mid-reply.
- **Managed AI counts at the provider's price plus 10%,** rounded up to a millionth of a dollar (`managedCharge`). A workspace's own Anthropic key counts at list price against the admins' caps, though the workspace pays Anthropic itself; a reply it reports under a model name we have no price for counts at its reservation. OpenAI and endpoints have no price table, so caps don't count them (decision 0078).
- **Caps, all monthly, in UTC months from the 1st; a request counts in the month it started:**
  - The server's cap for each workspace's managed AI: `AI_WORKSPACE_MONTHLY_CAP`, $10 unless set. Only managed requests count towards it: what a workspace spent on its own key never uses up what the server pays for.
  - The admins' own caps for the workspace and for each person, counting every mode. For managed AI both theirs and the server's hold.
  - An optional server-wide budget, `AI_MONTHLY_BUDGET`, kept in `app.ai_month_total` so it's one row to check.
  - A request that would pass a workspace's or a person's cap is refused with a message saying which. One that would pass the server's budget is told AI is busy on this server, which says nothing about other workspaces.
- **At most 30 requests a minute for each person,** whatever the mode.
- **Rows are kept 13 months.** A person's rows lose their name when their account goes; the AI screen shows them as a deleted account. The month's usage, by person, downloads as CSV.
- **Not in this PR:** the 80% and 100% notices to admins (PR 2).

## Decision: the endpoint fetcher

An admin types the endpoint's address and our server connects to it, so it must never reach our database, the host's own services or a cloud's metadata service (`endpoint.ts`):

- **Addresses:** https on 443, or on a port the server lists (`AI_ENDPOINT_PORTS`), with no user name or password in the address.
- **Private networks:** public addresses only, unless `AI_PRIVATE_ENDPOINTS=on` on a self-hosted install, which also allows http. The server's own name is refused either way.
- **Lookups:** the name is looked up once and every answer checked. The connection goes to an address that was checked, never to a second lookup.
- **No redirect is followed.**
- **Limits:** one clock of three minutes (ten for chat since [decision 0173](0173-chat-that-finishes.md)) for everything, headers and a stalled body included, and at most 2 MB of reply, counted after decompression.
- **Isolation:** a connection of its own, no proxy from the environment, and none of the SDK's headers that describe our machine.

The `openai` SDK is given this fetcher for endpoints and has no way round it.

## Decision: inline assist in the page

- **Asking:** from a toolbar beside a selection, Ctrl+J or Cmd+J, or `/ai` on a line, which works on the text above it. Ask AI is listed last in the "/" menu, found only by "ai" and "assist", so habits from before it ("/" then Enter for Text) keep working. A selection dragged to the start of the next block, or from the end of the one before, is trimmed to the text it covers. A selection that reaches into a table or toggle from outside it, or from one table cell into another, takes the whole table or toggle, so an answer never breaks cells apart. Only the selection, the page's title and up to 1,000 characters on either side are sent, inside tags that mark them as content. A selection may hold at most 20,000 characters.
- **Streaming:** the answer streams into a panel as one JSON object a line (`application/x-ndjson`).
  - The answer is never compressed, so each line reaches the browser as it is written. The staging Caddyfile leaves `/api/ai/inline` out of `encode` and flushes it at once.
  - Stop, Escape, closing the panel or leaving the page ends the request at the provider.
- **Nothing reaches the page until Accept,** which is one edit, undone in one step of its own (typing just before or after it isn't gathered into that step), and synced like any other. If the person lost edit access meanwhile, nothing goes in. An answer that failed partway can be tried again or discarded, never accepted.
- **A fallback model starts the answer again:** the server sends a `restart` line and the panel drops the words before it.
- **The selection is held with Yjs relative positions** while the answer is written. If the selected text changed meanwhile (someone typed inside it, or right before it), the answer goes in below rather than over their words, and the person is told why. Text typed right after the selection isn't part of it.
- **Placement:**
  - Summaries and continuations go below the selection's block, after a list rather than inside its item.
  - A selection reaching into a table, toggle, image, file, divider, page link, link card or code block also gets its answer below.
  - Several paragraphs in a heading are joined into one line; in a code block, line breaks are kept.
- **The panel says where the answer comes from** ("Answers by Claude, through Studio's managed AI"). Offline, Ask AI stays, greyed out, and says AI needs a connection.
- **What the app knows about AI is asked again** when the workspace opens, on coming back online, on leaving the AI screen, when the window comes back to the front, and when an answer is refused because AI is off or its key broke. Only the latest answer counts, and only a definite no (401, 403, 404) takes AI away: a failed check, such as during a deploy, leaves an open panel and its answer alone.

## Consequences

- **Deployment:** a deployment that wants AI sets `AI_ANTHROPIC_KEY` for managed AI and `AI_KEY_KEY` for workspaces' own keys. Without the first, workspaces can still use their own keys or endpoints.
- **The proxy:** a proxy other than our Caddyfile must not buffer or compress `/api/ai/inline`, or answers arrive all at once.
- **Prices:** changing a price is a code change (decision 0077). A row's cost is fixed when it is settled.
