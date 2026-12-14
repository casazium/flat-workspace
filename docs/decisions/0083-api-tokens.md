# 0083: API tokens

- Status: accepted
- Date: 2026-12-14
- Evidence: `packages/db/migrations/0033_api_tokens.sql` and `src/api-tokens.test.ts`; `apps/server/src/tokens/` (`tokens.ts`, `route.ts`, `tokens.test.ts`); `packages/access/src/roles.ts` (`makeTokens`, `manageTokens`); `apps/server/src/ai/route.ts` (`mcpEnabled` in the AI status); `apps/web/src/ai/TokensScreen.tsx` and its tests; `apps/web/src/workspace/Workspace.tsx` (the Tokens link and screen) and `Workspace.tokens.test.tsx`; `apps/web/e2e/tokens.spec.ts`
- Plan: [M6](../design/m6-ai-mcp.md), PR 3 ("API tokens and the MCP server"), "API tokens"; questions 10 and 13

## Context

The MCP server (PR 3b) needs a way for an AI tool to act as one person in one workspace without the person's session cookie. The plan settled the shape: a token per person, workspace and level, shown once, stored as a hash, checked in full on every call, rate limited in the database, and never in a URL, a log or an error. PR 3 is opened as two: 3a, the tokens (this record), and 3b, `/mcp` with the SDK and the tools. 3a changes nothing anyone sees until an owner or admin turns MCP on, and the switch for that comes with 3b.

## Decision

**A token** is `fw_` and 32 random bytes in base64url: 46 characters, 256 bits. The server keeps its SHA-256 and its first nine characters (`fw_` and six more) to tell tokens apart on screen; it never keeps or shows the token again. A token is looked up by its hash, which is unique. Its id (`tok_` and 16 characters) is what lists, revocations, the activity list and page history use.

**Made by members and up** (`makeTokens`: owners, admins and members, not guests; question 13), for themselves, in the workspace they're in, and only while MCP is on there. A token has a name (1 to 100 characters, trimmed; no control characters, and none of those that turn text around or are invisible, so a name can't read as another), a level (read; read and write; read, write and move to the trash, as the shared tools take: decision 0081) and an expiry of 7, 30, 90 or 365 days, or none. A person has at most 25 working tokens (neither revoked nor expired) in a workspace. Making one locks the person's membership row (`FOR NO KEY UPDATE`), so two made at once can't both pass the count, and a removal waits for it and then revokes it with the rest.

**Every call with a token checks, now:** that it exists and isn't revoked or expired; that its person is a current member who may have tokens; and that MCP is on. An unknown, malformed, revoked or expired token, and one whose person left or became a guest, all get the same 401, so the answer says nothing about which; MCP being off is a 403 that says so, since the token's holder can do something about it. The token's last use is written at most once a minute, and never moved back.

**Tokens stop with their person.** A database trigger on `workspace_member` revokes a person's tokens in a workspace when they are removed, become a guest, or their membership row is deleted. They don't come back if the person is invited again or made a member again: they make new ones. Doing this in the database rather than in the server's removal code covers every way a membership changes, including uploads from an owner's device and future admin tools.

**Revoking:** a person revokes their own; owners and admins (`manageTokens`) see everyone's tokens in the workspace that aren't revoked (an expired one marked as such) and revoke any. Someone else's token, one in another workspace, one already revoked and one that never existed all answer 404 the same way. A revoked or expired token stays as a row, so history and the activity list can still name it, and is deleted 90 days after it stopped working.

**Rate limits:** 60 calls a minute per token and 600 per workspace, counted in `app.api_call_count` (a row per token or workspace per UTC minute), so every server counts the same calls. The token's count goes first; a call refused by its token's limit isn't counted against the workspace, so one busy token can't use up its teammates' share by being refused. A refusal carries how many seconds are left in the minute, which `/mcp` sends as `Retry-After` (decision 0084). Counts older than an hour are deleted. `countCall` is used by `/mcp` in 3b.

**Members learn whether MCP is on** from the AI status every member's app already fetches (`mcpEnabled`), and see a **Tokens** link in the sidebar only then. The Tokens screen shows a new token once, selected and with a Copy button, and warns not to put a token in a connector a whole team shares (everyone using it would act as the person, Private pages included). Tokens are listed rather than tabled, so a phone shows each whole with its Revoke button in reach. With MCP off, the screen still lists and revokes, and says MCP isn't on.

**Neither table is published to devices** nor written by uploads. Fastify's request log doesn't include headers, so a bearer token never reaches it.

## Consequences

- A stolen token works until it is revoked, expires, or its person leaves: the screen shows when each was last used, so a person or an admin can spot one in use that shouldn't be.
- A person removed and invited back starts with no tokens. Tools they had connected stop and need a new token.
- 3a's tokens do nothing until 3b's `/mcp` takes them. While MCP is off, as it is in every workspace by default, the Tokens link doesn't show; the screen is reachable only at its address, where it says MCP isn't on.
- The limits (25 tokens, 60 and 600 calls a minute) are constants in `tokens.ts`; changing them needs no migration.

## Alternatives considered

- **Revoking in the server's removal code** instead of a trigger: memberships change through uploads as well as the server, and a path that forgot would leave tokens working for someone who left.
- **Checking membership only, and leaving tokens alone on removal:** a person invited back would get their old tokens back, including any they had forgotten or leaked.
- **Rate limits in memory:** simpler, but each server would count only its own calls, so the limit would grow with the number of servers.
- **Showing why a token failed** (revoked, expired, removed): useful to its holder, but it also tells someone holding a stolen token whether to keep trying. The screen shows the person their tokens' state instead.
- **A table on the screen:** it had to scroll sideways on a phone, where the header covered the Revoke button.
