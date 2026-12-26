# 0084: The MCP server and its SDK

- Status: accepted
- Date: 2026-12-14
- Evidence: `apps/server/src/mcp/route.ts`, `tools.ts` and `route.test.ts`; `apps/server/package.json` (the pinned SDK); `apps/web/src/ai/AiScreen.tsx` (MCP's switch), `ai/TokensScreen.tsx` (the server's address), `workspace/Workspace.tsx` (the status asked again after a change); `apps/web/vite.config.ts`; `deploy/staging/Caddyfile`; `apps/web/e2e/mcp.spec.ts`
- Plan: [M6](../design/m6-ai-mcp.md), PR 3 ("API tokens and the MCP server"), "The MCP server", "Content is data, never instructions"; questions 10, 13 and 14
- Builds on: [0081](0081-agent-edits.md) (the shared tools), [0083](0083-api-tokens.md) (the tokens)

## Context

PR 3a gave each member a token that acts as them in one workspace at one level (decision 0083). PR 3b is the door those tokens open: an MCP server that AI tools of the person's own (Claude, Claude Code, Cursor, VS Code) connect to. The tools behind it already exist (decision 0081): chat uses them, and each checks access as the screens do. The plan asked for stateless Streamable HTTP through the official TypeScript SDK's v2 packages, both the 2026-07-28 revision and 2025-era clients, no cookies or CORS, an `Origin` check, and the route through Caddy tested end to end.

## Decision

**The SDK.** `@modelcontextprotocol/server` 2.5.0 in `apps/server`, and `@modelcontextprotocol/client` 2.5.0 for its tests only, both pinned exactly. Both are Apache-2.0 and ship their LICENSE (no NOTICE file). Their dependencies are all on the allowlist: `@modelcontextprotocol/core` (Apache-2.0), `zod` (MIT), `@opentelemetry/api` (Apache-2.0), and for the client `jose`, `cross-spawn`, `eventsource`, `eventsource-parser` and `pkce-challenge` (all MIT). `pnpm license-audit` passes. The Fastify adapter (`@modelcontextprotocol/fastify`) and the Node adapter (`@modelcontextprotocol/node`, which brings Hono) aren't used. The adapter only adds Host and Origin checks, which we do in a line. Fastify sends a web `Response` body as a stream, so the server's own fetch-shaped handler needs no Node bridge.

**`POST /mcp`** is one handler from `createMcpHandler` with `legacy: "stateless"`. It serves 2026-07-28 requests, and 2025-era requests from a fresh server each, with the default response mode: JSON, upgraded to server-sent events only when a tool sends something before its result. Every request:

1. is refused with 403 if it carries an `Origin` other than the app's own (`PUBLIC_URL`), before the token is looked at. Desktop and command-line clients send none. A browser page on another site always does, and so does `null`.
2. is refused with 400, before anything is counted, if it is a batch (a JSON array: 2025-06-18 dropped batches, and the SDK would run up to a hundred calls from one counted request) or `subscriptions/listen` (a stream that stays open, which would outlive the token check made when it opened and hold one of the handler's shared places). The server also says its tool list never changes (`listChanged: false`), since a token's tools don't.
3. has its token checked now (decision 0083): hash, revocation, expiry, the person's membership and role, and whether MCP is on. Unknown, revoked, expired or removed all get the same 401, with `WWW-Authenticate: Bearer realm="mcp", error="invalid_token"`. MCP off is a 403.
4. is counted against the token's 60 a minute and then the workspace's 600 (decision 0083). Over either, it gets a 429 with `Retry-After`, the seconds left in the minute. Every POST counts, including a 2025 client's `initialize` and notifications, so such a client gets fewer than 60 tool calls a minute. The limit protects the server, and every request costs it a token check whatever it carries. Refusals before the token is accepted (401, 403) aren't counted; each costs one indexed lookup of a 256-bit token's hash.
5. reaches the SDK with the caller as its `authInfo`. The token's id stands in for the token. The `authorization` and `cookie` headers are not passed on, nor those that describe the connection (`host`, `connection`, `transfer-encoding`, `content-length` and the like), since the body Fastify parsed goes on as JSON of its own. If the client goes away before its answer is sent, the SDK is told, and stops what the request started. The session cookie is never read here, no CORS headers are sent, and every answer is `no-store`.

GET and DELETE get 405 with `Allow: POST`. Requests are at most 1 MiB (a tool's Markdown is at most 200,000 characters). Bodies that aren't JSON get Fastify's 415.

**The tools** are the shared ones (decision 0081), run as the token's person with the token's level:

- read: `whoami`, `search`, `list_pages`, `get_page`, `get_database`, `get_rows`, and `summarize_rows` since [0163](0163-totals-from-chat.md);
- write: `create_page`, `rename_page` ([decision 0132](0132-chat-rename-and-written-calls.md)), `append_to_page`, `update_page`, `create_row`, `update_row`, `move_page`;
- trash: `trash_page`, `trash_row`.

A token is offered only the tools its level allows. The 2026-07-28 spec lets the list vary with the authorization a request carries, and a model shouldn't be offered a tool that would only be refused. A tool not on the list is "not found". The shared tools also check the level, so a client that calls one anyway still gets nothing. Each tool has a title and honest hints:

- readers: `readOnlyHint`;
- writers: `destructiveHint` where they replace or take away;
- all: `openWorldHint: false`, since nothing reaches outside the workspace.

Descriptions are fixed text. Inputs are checked against JSON Schemas through the SDK's `fromJsonSchema`, and writes also take an optional `idempotencyKey`. With a key, a retry does nothing twice. Without one, a call works but isn't protected from being made twice: the page and row tools that need a key get one the server makes, and `append_to_page` and `update_page` simply write.

**Results are data.** A result is the tool's JSON as text: a page's Markdown comes inside it, with the page's id, never as words addressed to the model. A refusal by access says "doesn't exist or can't be reached" (or "changed"), never which. Any other failure is logged and answers "Something went wrong on the server; nothing more is known", so a database error's text never reaches a client.

**History.** Changes go through the shared tools as the person, so a page's version names the token (`via: "mcp"`, its id and its name). Rows, moves and trash go to the activity list (`app.agent_action`), as decision 0081 set out. A token's name can be up to 100 characters (decision 0083), while history notes allow 100 UTF-16 units. The name is cut there at a character boundary, so a name of emoji is kept shortened, not refused.

**Private pages** are the person's to use through their own token: no admin can read what a person's own tool is sent. The Tokens screen warns against putting a token in a connector a team shares (decision 0083).

**MCP's switch** is on the AI screen, apart from AI's (question 10). It is off by default, and turning it off stops every token of the workspace at once. It doesn't depend on AI being on: the tool pays for its own model. After any change is saved there, the screen tells the workspace to ask for the AI status again, so the Tokens link (and Chat) follow at once rather than after the owner leaves the screen. The Tokens screen shows where to connect: the app's origin and `/mcp`.

**Routes.** Vite's development and preview servers proxy `/mcp` to the API. The staging and Coolify Caddyfile has a `handle /mcp` that passes replies on as they are written (`flush_interval -1`) and leaves `/mcp` out of compression. Only `/mcp` itself goes to the API, nothing under it. The end-to-end suite runs Caddy in Docker with that Caddyfile, in front of the test stack's API: host networking on Linux, the host gateway elsewhere. Through it, it checks a token's tool call, a tool list of several kilobytes that comes back uncompressed, that nothing under `/mcp` reaches the API, and the API's own 401. Caddy's admin endpoint is turned off in that copy, and the container has a name and port of its own, so runs on a shared machine don't collide. On CI, a missing Docker fails the test rather than skipping it.

**Signing in** is phase 1 only: the token as `Authorization: Bearer`. OAuth (`/.well-known/oauth-*`, the consent screen) is PR 4 (question 14). Nothing answers `/.well-known/oauth-protected-resource` yet, so a client set up without a header finds no way to sign in rather than a wrong one. (Since PR 4a, [decision 0085](0085-mcp-oauth.md): the 401 names the resource's metadata, and clients sign in with OAuth.)

## Consequences

- Any tool that can send a header connects: Claude Code (`claude mcp add --transport http …` with `--header "Authorization: Bearer …"`), Cursor and VS Code. Claude's connectors and ChatGPT need OAuth and wait for PR 4 (since PR 4a, [decision 0085](0085-mcp-oauth.md), they connect).
- The SDK is two releases into v2 and the spec is five months old. The versions are pinned. The tests run the SDK's own client in both eras, and the end-to-end tests send a 2025 client's exchange as plain JSON-RPC, so an upgrade that changes either is caught.
- A 2025-era client spends some of its 60 calls on handshakes.
- Tests: `apps/server/src/mcp/route.test.ts` (both eras through the SDK's client; levels and their tool lists; history and the activity list; refusals; 401, 403, 405, 413, 415 and 429; the server's own failures; emoji names; idempotency) and `apps/web/e2e/mcp.spec.ts` (the switch, a member's token making a page that shows in their sidebar, switching off, and Caddy).

## Alternatives considered

- **The v1 SDK** (`@modelcontextprotocol/sdk`, MIT). It speaks only the 2025 revisions, gets fixes until about January 2027, and brings Express, Hono and more. The plan chose v2.
- **Writing the protocol ourselves.** JSON-RPC is small, but the 2026-07-28 envelope, the 2025 fallback and server-sent events are where clients differ. The SDK's are what clients are tested against.
- **One tool list for every token.** A read token would offer writers its model can't use, and each refusal costs the person a round.
- **Counting only tool calls.** It's kinder to 2025 clients, but every request costs the server a token check, whatever it carries.
- **Counting each message of a batch.** Batches are gone from the current revisions, and no client we support sends one; refusing them is simpler and leaves nothing to get wrong.
- **An `Origin` allow-list beyond the app's own.** No client we support sends one. A browser-based client can be added by name when one needs it.
