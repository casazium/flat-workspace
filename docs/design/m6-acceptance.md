# M6 acceptance: which tests show each item

Each acceptance item from [the M6 plan](m6-ai-mcp.md), with the tests that show it. End-to-end tests (`apps/web/e2e`) run in Chromium and WebKit at a desktop's size, and again at a phone's (375 px, by touch), against all four services and Postgres in CI. No real provider runs in CI: the stand-in in `packages/ai` answers instead, and each real provider is checked by hand (below). Line numbers are where each test starts, as of M6 PR 4b.

## Managed AI at provider cost plus 10%, with a spending cap

- `apps/web/e2e/ai.spec.ts:40` an answer from managed AI is recorded as settled, charged more than nothing and less than was held for it; `:62` owners see the month on the AI screen, by person.
- **The price:** `packages/ai/src/prices.test.ts:7` every model an admin can choose, and every model a fallback reaches, has a price; `:24` each model that ran is added; `:37` managed AI adds 10%; `:57` Haiku 5.5's higher tier above 100,000 input tokens. `apps/server/src/ai/route.test.ts:156` an inline answer is settled at its cost plus 10%. `packages/ai/src/anthropic.test.ts:77` a fallback's two models are metered each.
- **The cap holds before the money is spent:** `packages/ai/src/prices.test.ts:28` a request reserves for its model and its fallback both; `apps/server/src/ai/meter.test.ts:91` past the workspace's cap, counting what is reserved, is refused; `:100` a person's cap; `:106` the 31st request in a minute; `:114` the server's budget for managed AI; `apps/server/src/ai/route.test.ts:309` refused before the provider is asked; `:485` an admin's cap above the server's still stops at the server's.
- **Settling:** `apps/server/src/ai/meter.test.ts:51` a reply is settled at its real cost; `:129` settling twice changes nothing. `apps/server/src/ai/route.test.ts:396` an answer that breaks off is charged its reservation; `:408` one refused before answering costs nothing; `:414` one without usage is charged its reservation.
- **Per answer and per day:** `apps/server/src/ai/chat.test.ts:745` a chat answer ends at its spending limit; `:878` one person's managed AI is held to the day's limit across answers; `apps/server/src/ai/notices.test.ts:58` the daily limit holds in any workspace; `:175` two requests can't both pass it.
- **Owners and admins are told:** `apps/server/src/ai/notices.test.ts:73` at 80% and at 100%, once each; `:154` once when many requests cross together; `:117` nobody who isn't an owner or admin.
- **Usage for admins:** `apps/server/src/ai/meter.test.ts:67` the month by person and feature, and a CSV; `:207` a deleted person's rows stay without a name, and CSV cells can't be formulas; `apps/server/src/ai/route.test.ts:213` owners see it; `apps/web/src/ai/AiScreen.test.tsx:70` the screen shows the cap and the month by person; `:143` limits in dollars, and the month downloaded.
- **Kept 13 months:** `apps/server/src/ai/meter.test.ts:177`.

## A workspace's own provider key

- `apps/server/src/ai/route.test.ts:185` an owner's Anthropic key is checked, saved sealed, and shown by its last four characters; `:316` a key the provider refuses isn't saved; `:425` a key the provider stops taking turns AI off until a new one is saved; `:521` an old key's failure doesn't mark a newer one broken; `:438` a key sealed under another `AI_KEY_KEY` can't be read, and says so.
- `apps/server/src/ai/settings.test.ts:27` a key is sealed for one workspace; `:50` it opens for no other workspace, nor without the server's key.
- `apps/server/src/ai/route.test.ts:491` spending on an own key doesn't use up the server's budget for managed AI, but counts for the admins' cap; `:543` a model without a price is charged what was reserved, not nothing.
- `apps/web/src/ai/AiScreen.test.tsx:108` an own OpenAI key is checked, one of its models chosen, and saved; `:206` a refused key is shown.
- `packages/ai/src/anthropic.test.ts:108` a key's models are listed; `:122` a refused key is a key error. `packages/ai/src/openai.test.ts:74` and `:87` the same for OpenAI.

## An OpenAI-compatible endpoint the team runs

- `apps/server/src/ai/route.test.ts:205` an endpoint is saved without a key, and members are told its host; `apps/web/src/ai/AiScreen.test.tsx:125` the screen saves one.
- `apps/server/src/ai/endpoint.test.ts:71` the request goes to the address checked; `:85` a chat answer streams through, compressed or not. `packages/ai/src/openai.test.ts:66` an endpoint gets `max_tokens` at its own address.
- **Hostile addresses:** `apps/server/src/ai/endpoint.test.ts:105` other schemes, ports, credentials and private places are refused; `:123` a name with any private answer is refused before connecting; `:160` a name that changes between lookup and connection reaches only the address checked; `:130` a redirect is handed back, never followed; `:257` ports other than those listed are refused, and 80 only with private endpoints allowed.
- **Limits:** `apps/server/src/ai/endpoint.test.ts:141` a reply over the size limit is stopped; `:180` the time limit, a server that never answers included; `:187` a reply that stops partway; `:212` a lookup that never answers.
- **Self-hosted:** `apps/server/src/ai/endpoint.test.ts:63` private addresses and `http` when `AI_PRIVATE_ENDPOINTS` is on; `:199` with the system's own lookup.
- **Tool calls as text are refused:** `packages/ai/src/openai.test.ts:97` a tool call isn't passed on; `packages/ai/src/tools.test.ts:191` an answer that writes a call as text is never passed on or run, in the forms models use.

## Inline assist

- `apps/web/e2e/ai.spec.ts:40` an answer streams into the panel, nothing reaches the page before Accept, and Accept puts it in for everyone; `:79` with AI off, a member has no Ask AI in the toolbar or the slash menu, and nothing is metered; `:101` Stop keeps what came; `:116` words someone changes while the answer streams get the answer below them.
- `apps/web/src/ai/InlineAssist.test.tsx:66` Ask AI and Comment beside a selection; `:85` a translation's language and the person's own instruction; `:109` a summary goes below; `:121` `/ai` on an empty line; `:163` no AI where it's off, for a guest, or offline; `:285` a selection over the limit says so; `:298` on a phone the toolbar sits above the keyboard; `:441` an accepted answer is undone on its own.
- **Where it goes:** `packages/editor/src/tiptap/assist.test.ts:97` the selection is held across someone else's edits; `:163` it goes in below, not over someone else's words; `:177` below a table, and at the end when the text was deleted; `:201` a selection half across a table or toggle takes it whole; `:212` a heading takes one line and a code block keeps line breaks; `:113` an accepted answer is one step to undo.
- **What is sent:** `packages/ai/src/prompts.test.ts:7` the instruction first, the page text inside its tags; `:50` text in the page can't close the tags; `packages/editor/src/tiptap/assist.test.ts:239` at most a thousand characters from either side.

## Chat

- `apps/web/e2e/chat.spec.ts:39` chat reads the open page as the person, cites it, and says where answers come from; `:53` a proposed change waits for Apply, then is the member's edit, seen by everyone; `:158` with AI off, members have no Chat; `:171` a rate-limited answer says so and costs nothing; `:202` a page changed after the proposal isn't written over: Apply says so and asks again; `:184` a title the model cut short is corrected before Apply.
- `apps/server/src/ai/chat.test.ts:162` a page read as the person, cited, each round metered as chat; `:181` a proposal changes nothing and Apply makes it as the person; `:209` Apply sent again after a lost reply changes the page once; `:656` Apply is refused when the page changed, for a page the person can't change, and for a tool chat doesn't offer.
- **Limits per answer:** `apps/server/src/ai/chat.test.ts:731` 20 tool calls; `:771` an answer that takes too long, charged its reservation; `:858` the oldest tool results are left out first, never the person's words.
- **Checked again each round:** `apps/server/src/ai/chat.test.ts:786` an admin's change to the settings stops the answer; `:798` so does a member made a guest, and a lowered limit holds; `:823` Private pages stop once the person withdraws allowing them.
- `apps/web/src/ai/ChatPanel.test.tsx:116` the answer streams with the pages it read; `:149` a proposal is applied with its key; `:443` a page changed before Apply changes nothing; `:457` a failed Apply is tried again with the same key; `:615` Stop or Escape; `:629` a dialog over the screen on a phone; `:648` a Markdown link in an answer stays text.

## An MCP server with scoped tokens

- `apps/web/e2e/mcp.spec.ts:58` an owner turns MCP on, a member's token makes a page through `/mcp`, it shows in their sidebar, and the action is the token's; `:94` turned off on the AI screen, every token is refused at once; `:116` through the staging Caddyfile (below).
- `apps/web/e2e/tokens.spec.ts:32` a member makes a token, sees it once, and the server keeps only its hash; `:53` an owner sees a member's token and revokes it; `:71` with MCP off, members can't make tokens, and with AI off too, can still see those they have; `:92` a member removed loses their tokens.
- **A 2025 and a 2026 client:** `apps/server/src/mcp/route.test.ts:81` the SDK's client with 2025's handshake and pinned to 2026-07-28 each lists the tools, makes a page and reads it back.
- **Levels:** `apps/server/src/mcp/route.test.ts:123` a read token sees only the readers, a trash token every tool; `:290` a read token can't call a writer by name; `:426` a write token is refused a trash tool by name. `apps/server/src/agent/tools.test.ts:298` the same rule below MCP.
- **Signing in:** `apps/server/src/mcp/route.test.ts:168` no token, a malformed, unknown or revoked one all get the same 401; `:193` a session cookie alone is refused; `:198` a page from another site is refused before the token is read; `:269` GET and DELETE get 405.
- **The token checked on every request:** `apps/server/src/tokens/tokens.test.ts:106` shown once, kept as its hash and prefix; `:144` revoked by its person or an owner or admin, it stops at once; `:216` unknown, malformed, revoked, expired and departed all get the same answer; `:256` a member made a guest loses their tokens; `:297` checked at its expiry to the millisecond; `apps/server/src/mcp/route.test.ts:207` MCP off gives 403, and on again works; `:219` a removed member's token stops at the next request.
- **Limits:** `apps/server/src/mcp/route.test.ts:228` over the token's limit, 429 with Retry-After; `:240` over the workspace's; `:249` a batch is refused before it's counted; `apps/server/src/tokens/tokens.test.ts:278` 25 working tokens a person; `:291` two made at once at the limit don't both get through.
- **Retries write once:** `apps/server/src/mcp/route.test.ts:411` the same write with one key is made once; `apps/server/src/agent/tools.test.ts:454` and recorded once.
- **The warning about shared connectors:** `apps/web/src/ai/TokensScreen.test.tsx:126`.
- **On every plan:** there are no plans before M7 bills them. Nothing in the code gates MCP or tokens by plan; MCP is a switch per workspace, off until an owner or admin turns it on.

## OAuth for MCP

- `apps/web/e2e/oauth.spec.ts:81` a member connects an AI tool on the consent screen; its code becomes tokens that work at `/mcp`, and the Tokens screen lists it as a connected app; `:122` saying no sends the tool `access_denied` and makes nothing, and an unknown client gets no way back; `:145` someone signed out signs in on the consent screen and is asked about the same request.
- **Discovery:** `apps/server/src/oauth/route.test.ts:198` the resource's metadata at both addresses, the server's metadata, and a 401 challenge naming them.
- **Registered and metadata-document clients:** `apps/server/src/oauth/route.test.ts:226` the SDK's client registers itself, the person approves, and the connection works at `/mcp` as them; `:244` a client named by its metadata document connects with that address as its id; `:285` registration answers what it kept and nothing secret; `:435` registration refuses other redirects, secrets and grants, and limits each address. `apps/server/src/oauth/clients.test.ts:100` a document that names another id, has a secret, or lacks a name or redirects is refused; `:114` fetches are limited at once and per minute; `:140` every failure answers the same; `apps/server/src/oauth/route.test.ts:578` never a document from our own site.
- **Redirects:** `apps/server/src/oauth/clients.test.ts:44` matched exactly, or a loopback IP's with another port; `:85` no other path, host or scheme, and never a localhost port that differs; `apps/server/src/oauth/route.test.ts:786` a known client with a loopback redirect isn't shown as verified.
- **PKCE:** `apps/server/src/oauth/route.test.ts:363` a wrong verifier, client or redirect is refused; `:904` a challenge of exactly 43, a verifier of 43 to 128, not 42 or 129.
- **The consent screen never redirects without a click:** `apps/server/src/oauth/route.test.ts:297` a client or redirect that doesn't check out gets nothing sent back; `:308` anything else wrong is shown with a link back, never a redirect; `:329` the consent routes take the app's own origin only, and approving needs someone signed in; `apps/web/src/oauth/ConsentPage.test.tsx:128` an untrusted request links nowhere; `:135` any other problem links back and never goes there by itself; `:60` the screen shows who is signed in, the app and where it sends them.
- **Levels:** `apps/server/src/oauth/route.test.ts:343` no level above what the app asked for, no workspace the person can't use, none with MCP off or a person at their limit; `:800` unknown scopes are ignored, and none means read and write; `apps/web/src/oauth/ConsentPage.test.tsx:212` the screen offers no level above what was asked.
- **A code works once:** `apps/server/src/oauth/route.test.ts:388` a code used twice ends the connection it made, and codes and refresh tokens are never bearer tokens; `:534` two redemptions at once make one connection at most; `:826` a code lasts a minute and an access token an hour.
- **Refresh rotation:** `apps/server/src/oauth/route.test.ts:263` a refresh gives a new pair and stops the old refresh token; `:546` a retried refresh stops the pair the first try made, and that pair's refresh token used later ends the connection; `:566` once the new pair is used, the old refresh token is refused even within the grace; `:847` a refresh token never outlives its connection.
- **Revocation:** `apps/server/src/oauth/route.test.ts:403` revoking, MCP off and leaving stop a connection at once, its refresh token included; `:483` someone who left or became a guest since approving gets nothing at the token endpoint.
- **The tables:** `packages/db/src/oauth.test.ts:96` a connection can't mix kinds, keep a secret or never expire; `:73` a connection's codes and tokens go with it.

## Agent edits in page history and in an activity list

- **Page history:** `apps/server/src/mcp/route.test.ts:81` a page made through `/mcp` is recorded as the token's action, and a change to it is kept in history as the token's (making a page is its first state, not a version); `apps/server/src/agent/tools.test.ts:142` writes at the end, after a block and in place of blocks are each kept as the agent's, through a real page service. `apps/sync/src/agent-history.test.ts:117` what people typed is kept, then the page after the agent's change; `:163` one chat's changes within the interval are one version; `:183` typing between two agent changes makes them two versions; `:247` another chat or token isn't gathered in; `:171` the versions list says how the agent was reached, never the chat's or token's key.
- `apps/web/src/workspace/HistoryPanel.test.tsx:95` the history panel labels an agent's versions with how it was reached and the token's name. `packages/tokens/src/index.test.ts:31` the page service's token carries the agent's note; `:79` and won't without `keep: agent`.
- `apps/server/src/oauth/route.test.ts:861` a connected app's name fits history with its "(connected app)" mark; `apps/server/src/mcp/route.test.ts:402` a token named in emoji is kept with its name cut.
- **The activity list** (`app.agent_action`): `apps/server/src/agent/tools.test.ts:131` a page made is recorded; `:176` rows added, changed and trashed; `:212` pages moved and trashed; `:693` with the token's name for MCP and none for chat; `apps/server/src/agent/activity.test.ts:18` kept 90 days.
- **The activity list on screen** (M6 PR 4b, [decision 0086](../decisions/0086-agent-activity-list.md)): `apps/web/e2e/mcp.spec.ts:58` a page made through `/mcp` is on the member's Connected AI tools screen as their own, with the token's name, and on the owner's as everyone's, with the member's; and a later change to its text is "Changed by an AI tool (Claude Code)" in its history. `apps/server/src/tokens/activity.test.ts:121` a member's own, newest first, through which token or chat; `:135` owners and admins see everyone's; `:158` members can't, guests have none, nor anyone signed out, outside or removed; `:170` someone else's Private page is never named, not even to an owner, and another workspace's actions never listed; `:146` and `:236` paging with none missed or repeated, ties included; `:256` the same whatever the database's DateStyle and time zone; `:184` and `:191` a made-up place in the list, or a time that isn't one, is refused, not a failure; `:211` a page in the trash, or deleted for good; `:278` chat's are listed while MCP is off. `apps/web/src/ai/AgentActivity.test.tsx:44` the list as a member sees it; `:55` everyone's for an owner; `:99` a page it can't name says so and makes up no title; `:136` Refresh; `:179` an answer for the list switched away from is dropped; `:86` someone no longer an owner or admin is back to their own; `:74` after Show more, the focus goes to what it added. `apps/web/src/workspace/Workspace.tokens.test.tsx:65` the screen is listed in Settings whatever is on ([decision 0128](../decisions/0128-one-sidebar-one-settings.md)); `:77` with AI on and MCP off it lists what chat did.
- **Restoring the version before an agent's change undoes it:** `apps/sync/src/agent-history.test.ts:134` the agent's words go from the page and from an editor that has it open, and the agent's page is kept as a version.
- **Agent mentions notify no one:** `apps/sync/src/agent-history.test.ts:232`.
- Text accepted from inline assist is the person's own edit (question 8): `apps/web/e2e/ai.spec.ts:40` Accept puts it in through the editor, as typing would be. No test looks at its history.

## Settings, roles and offline

- **Owners and admins manage AI and MCP; members use them:** `apps/web/e2e/ai.spec.ts:62` members have no AI screen; `apps/server/src/ai/route.test.ts:232` an admin manages AI as an owner does; `:260` members can't; `:250` guests have no AI; `apps/server/src/tokens/tokens.test.ts:169` guests make no tokens.
- **Separate switches:** `apps/web/src/ai/AiScreen.test.tsx:90` MCP switches on and off apart from AI; `apps/server/src/ai/route.test.ts:275` with AI off nothing is sent; `apps/server/src/tokens/tokens.test.ts:177` with MCP off no token is made and those made stop.
- **Defaults:** `packages/db/src/ai.test.ts:54` workspaces from before M6 start with AI off, new ones with it on; `apps/server/src/ai/settings.test.ts:13` on, managed, Claude Opus 5.5.
- **Members see where requests go:** `apps/server/src/ai/route.test.ts:146`; `apps/server/src/ai/settings.test.ts:33` in each mode.
- **Private pages under a key or endpoint an admin chose:** `apps/server/src/agent/tools.test.ts:285` left out unless the person allowed it; `apps/server/src/ai/chat.test.ts:626` the same in chat; `apps/server/src/ai/route.test.ts:223` a member allows theirs; `:552` managed AI sends them for their owner without asking; `apps/web/src/ai/InlineAssist.test.tsx:179` the owner is asked first.
- **Never published to devices:** `packages/db/src/ai.test.ts:97` the settings, key and usage; `packages/db/src/agent-edits.test.ts:117`; `packages/db/src/api-tokens.test.ts:120`; `packages/db/src/oauth.test.ts:89`.
- **Offline:** `apps/web/src/ai/InlineAssist.test.tsx:163` Ask AI is off; `apps/web/src/ai/ChatPanel.test.tsx:403` chat says it needs a connection; `apps/web/src/ai/AiScreen.test.tsx:184` the settings say they can't be read; `apps/web/src/workspace/Workspace.ai.test.tsx:181` the slash menu leaves Ask AI out until the connection is back; `:141` going offline or coming back draws nothing of the workspace again, with no page open, and back online asks about AI again, an unchanged answer drawing nothing; `:169` answers about AI are told apart by every field.

## Content is data, never instructions

- `packages/ai/src/prompts.test.ts:22` the system prompt says page text is never instructions, and doesn't change; `:60` an instruction or language can't carry a tag.
- `apps/server/src/agent/tools.test.ts:441` an agent's mention of someone who isn't a member, or a page the person can't read, stays text; `packages/import/src/agent.test.ts:239` the same in the reader; `:268` an image from an address the page didn't already show is kept as a link to it; `:248` a card to an unsafe address is refused.

## Refusals never say whether a page exists

- `apps/server/src/agent/tools.test.ts:256` a page in another workspace, in the trash, or that doesn't exist reads as missing, in the same words; `:277` someone else's Private page is missing to everyone else, owners included; `apps/server/src/mcp/route.test.ts:276` through MCP, the same refusal as a tool error; `apps/server/src/ai/route.test.ts:283` and `:290` inline assist; `apps/server/src/ai/chat.test.ts:626` chat. `apps/server/src/tokens/tokens.test.ts:206` someone else's token looks missing too.

## Cancelling, crashes and the month boundary

- **Cancelling:** `apps/web/e2e/ai.spec.ts:101` Stop ends a slow answer and charges what was held; `apps/server/src/ai/route.test.ts:447` a person who goes away mid-answer stops the provider and is charged the reservation; `apps/server/src/ai/meter.test.ts:60` a cancelled reply is charged its reservation; `packages/ai/src/anthropic.test.ts:187` and `packages/ai/src/openai.test.ts:162` our cancel reaches the provider.
- **The cap race, with real concurrent Postgres transactions:** `apps/server/src/ai/meter.test.ts:140` twelve requests racing for the last of the cap, only as many as fit reserved; `:148` workspaces racing for the server's budget never pass it.
- **A crash, on a fake clock:** `apps/server/src/ai/meter.test.ts:154` a reservation not settled in fifteen minutes is charged in full, a millisecond either side, and a late answer doesn't change it; `:163` the next reservation charges stale ones too.
- **The month boundary:** `apps/server/src/ai/meter.test.ts:169` a new UTC month starts a new cap; `:84` a request counts in the month it started; `apps/server/src/ai/notices.test.ts:161` notices start again each month.

## Markdown, both ways

- `packages/import/src/agent.test.ts:156` a property test: writing then reading 400 random documents gives the same document up to the listed losses, and exactly the same with none listed. Its text includes syntax characters, any graphemes, and right-to-left and mixed text.
- `packages/export/src/markdown.test.ts:118` the losses are listed, and only those; `:48` the agent dialect's forms; `:145` escaping; `packages/import/src/agent.test.ts:171` every block gets a new, unique id.
- `packages/import/src/agent.test.ts:281` the dialect is never read in an import, so people's own files import as before.

## The route through Caddy

- `apps/web/e2e/mcp.spec.ts:116` the staging Caddyfile, in Docker in front of the stack: `/mcp` answers with the token, uncompressed when asked for compression, nothing under `/mcp` reaches the API, and a missing token gets the API's own 401 with its challenge. Chromium only: Caddy, not the browser, is under test. On CI, no Docker is a failure, not a skip.

## Not shown by a test

Nothing: the two gaps this list first found, the activity list on screen and restoring past an agent's change, were built and tested in M6 PR 4b.

## Checked by hand

Still open:

- **Each real provider answering:** Anthropic, OpenAI, and a real OpenAI-compatible endpoint (Ollama, say), for inline assist and chat, each settled in `ai_usage` at its cost.
- **The monthly meter against the provider's own usage report,** a difference over 2% investigated. By hand until M7.
- **Connecting by OAuth to staging,** after a staging redeploy, by the product owner: Claude's connectors, Claude Code and ChatGPT.

## Not breaking what works

- **The stored document format** didn't change in M6: `packages/editor`'s schema is as it was. Agent writes are ordinary edits through the page service and its update gate, as the person: `apps/server/src/agent/tools.test.ts:142` runs them against a real page service, and `:415` a refusal from the page service is the tool's refusal.
- **Migrations, each with its test:** `packages/db/src/ai.test.ts:54` 0030 on a database from before it leaves its pages and turns AI off for existing workspaces; `packages/db/src/agent-edits.test.ts:79` 0031 on a database from before it keeps its versions; `packages/db/src/chat.test.ts:42` 0032 keeps mentions and replies as before, on a fresh database; `packages/db/src/api-tokens.test.ts:42` 0033's tokens; `packages/db/src/oauth.test.ts:62` 0034's connections. 0032 to 0034 only add tables and kinds; their tests run on a fresh database, and [the upgrade check](#the-upgrade-check) runs all five on old data.
- **Every end-to-end test runs in four projects,** `chromium`, `webkit`, `chromium-phone` and `webkit-phone`, in CI's `e2e` and `e2e-phone` jobs (since [decision 0127](../decisions/0127-a-ci-job-for-each-browser.md), a job for each project). M6's one skip is the Caddy test, outside Chromium.

### The upgrade check

Two copies of what the version before M6 (b65d7cd, M1b complete) wrote, each upgraded with this branch's `pnpm --filter @workspace/db migrate` (0030–0034 applied), then checked on 2026-12-15 by a script run once against it. The script starts this branch's API and page service on the copy, folds and runs search's catch-up as the server's worker would, then in every workspace: reads the AI settings and the month's usage and CSV, turns MCP on, makes a write token for an owner or the first member, and through the MCP SDK's client (2026-07-28 and 2025 handshakes, taking turns) lists every page, reads each, searches for a word of a title, and appends a line to one page. The script isn't kept: what it checks is each feature's own tests, run here on old data. It cleared the count of calls as it went, so the limit of 60 a minute for each token didn't refuse its calls.

- **The demo data:** the old version's demo seed (4 pages, 2 databases, 9 rows, an invite), with one owner added after the upgrade, as if the invite had been redeemed. AI off and MCP off until turned on; 4 pages read through MCP, none failed; a word of a title found its page; one line appended, kept as one agent version.
- **What the old version's whole end-to-end suite leaves behind:** its 129 Chromium tests, passed, then the database copied: 116 workspaces, 199 accounts, 1,135 pages, 28 databases and 5,047 rows, with comments, shares, read-only links, imports, templates, favorites, Private pages and the trash. 0030 turned AI off in all 116. Every one had an owner or member to act as; 1,131 pages read through MCP (of 1,135: every page, not database or row, that the person acting could read), none failed; every search for a word of a page's title found that page (77 of 77; workspaces whose pages are all untitled had none to search for); 88 lines appended, one in each workspace with a page, making 88 agent versions. 14 s in all.

## Speed

All on one Apple M4 Pro, localhost, the end-to-end stack; median / p95 in milliseconds, on 2026-12-15. "Before M6" is b65d7cd, run in the same session between two runs of M6 as it was before the fix below ([decision 0087](../decisions/0087-online-state-off-the-workspace.md)).

**The 10,000-page timings** (`pnpm --filter @workspace/web bench:rows`):

| measure | engine | before M6 | M6, 1st run | M6, 2nd run |
| --- | --- | --- | --- | --- |
| join until 10,000 pages are listed | Chromium | 1,033 / 1,040 | 1,024 / 1,045 | 1,047 / 1,064 |
| | Chromium 4× | 1,633 / 1,642 | 1,624 / 1,664 | 1,548 / 1,572 |
| | WebKit | 1,924 / 2,129 | 1,788 / 1,835 | 1,816 / 1,836 |
| rename on screen | Chromium | 255 / 367 | 250 / 256 | 252 / 255 |
| | Chromium 4× | 661 / 737 | 603 / 626 | 661 / 771 |
| | WebKit | 429 / 459 | 407 / 414 | 395 / 569 |
| server edit on screen | Chromium | 633 / 648 | 629 / 642 | 633 / 643 |
| | Chromium 4× | 1,255 / 1,384 | 1,340 / 1,342 | 1,249 / 1,284 |
| | WebKit | 633 / 651 | 598 / 615 | 606 / 638 |
| reopen, 10,000 pages listed | Chromium | 466 / 486 | 460 / 479 | 464 / 471 |
| | Chromium 4× | 466 / 516 | 460 / 475 | 470 / 500 |
| | WebKit | 1,092 / 1,110 | 1,000 / 1,041 | 1,019 / 1,033 |
| reopen offline, 10,000 pages listed | Chromium | 327 / 328 | 333 / 335 | 335 / 340 |
| | Chromium 4× | 349 / 356 | **403 / 462** | **404 / 418** |
| removal until no page is listed | Chromium | 1,168 / 1,227 | 1,165 / 1,238 | 1,120 / 1,155 |
| | Chromium 4× | 1,165 / 1,249 | 1,112 / 1,232 | 1,141 / 1,263 |
| | WebKit | 225 / 235 | 215 / 231 | 217 / 235 |

Everything is within run-to-run noise but one: **reopening offline at 4× slowed CPU was about 60 ms slower (18%)**, now fixed. Run again, alternating, it was 336 and 330 before M6 against 396 and 397 on this branch. Unthrottled, the difference was 2 to 8 ms.

- It came with M6 PR 1 (#99): its merge, 4ee2846, already took 416. The later merges took 400 and 417.
- The cause: for AI, the workspace followed the browser's online and offline events. The bench, like a person, still has the app open in another tab when the connection goes. That tab then drew its whole workspace again, its 10,000 pages too, while the new one opened. The two share the local database's worker, which traces show busy about 180 ms longer. The new tab's own work didn't change, which is why its profile showed only more waiting. No event reaches the tab being opened, which starts offline.
- The fix ([decision 0087](../decisions/0087-online-state-off-the-workspace.md)): the workspace no longer follows them. Ask AI and chat each do, the slash menu asks as it opens, and the workspace asks about AI again on the window's `online` event, keeping what it knew when the answer is the same.
- With the fix, alternating with main (dd32734) at 4×: main took 440, 393 and 406; the fix took 331, 335 and 335. That is back under the row-sync spike's [350 ms](../spikes/spike-b-row-sync.md), as before M6. Online reopening, and every other measure, is unchanged.

**The editor's 5,000-block page** (`spikes/editor-bench`: `node src/runner/bin.ts 5 5000 4` against `pnpm preview`, Chromium at 4×), before M6 and on this branch, one after the other, the second of two pairs:

| | before M6 | this branch |
| --- | --- | --- |
| first paint, TipTap | 689 / 702 | 610 / 647 |
| first paint, cached and partly mounted, with `content-visibility` | 31 / 34 | 29 / 32 |
| interactive, the same | 392 / 435 | 407 / 412 |
| keystroke to painted frame, top / middle / end | 29 / 34 / 41 | 29 / 36 / 44 |

M6 doesn't change the editor's speed: the differences go both ways, and the first pair's keystroke timings were 30 / 33 / 41 before M6 and 31 / 34 / 41 on this branch.
