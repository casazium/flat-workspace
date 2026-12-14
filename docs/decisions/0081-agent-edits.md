# 0081: Agent edits and the shared tools

- Status: accepted
- Date: 2026-12-14
- Evidence: `packages/tokens/src/index.ts` (`keep: "agent"`, `agentNote`); `apps/sync/src/history.ts` (`keepAgentBefore`, `keepAgentAfter`), `store.ts` (`append`), `writer.ts`, `server.ts` (`checkFrom`); `packages/db/migrations/0031_agent_edits.sql`; `apps/server/src/imports/bodies.ts` (`edit`, `read`); `apps/server/src/agent/` (`blocks.ts`, `tools.ts`, `activity.ts`) and their tests; `apps/sync/src/agent-history.test.ts`
- Plan: [M6](../design/m6-ai-mcp.md), PR 2 ("Markdown, the tools, chat and agent edits"), "One layer of tools, two front doors" and "Agent edits"

## Context

Chat (PR 2c) and the MCP server (PR 3) let a model read and change a workspace as the person who asked. The plan says both use one set of tools, written once with one set of access tests. Anything an agent changes must show in history apart from what people typed, and an agent's mentions must notify nobody.

Before this, a page's history knew four kinds of version, each the page *before* something replaced it: edits, restore, import, repair.

## Decision

**Agent versions are the page after the change.** A one-page token can now carry `keep: "agent"` with a note: chat or MCP, a key naming the chat panel or the API token, and, for MCP, the token's name. The page service handles each change from such a connection in the transaction that stores it:

1. If people wrote since the last version, the page before the change is kept as an `edits` version, so their words and the agent's are never in one version. A page nobody has written in yet keeps nothing.
2. The page after the change is kept as an `agent` version with the note. If the newest version is this same person's agent version through the same chat or token, from less than ten minutes ago, it is brought up to date instead. Another person's never is, whatever key their chat has. Each change restarts the ten minutes.
3. Everything up to the change counts as kept. A compaction afterwards owes nothing, so the agent's next change still joins its version.

An agent's change is always a row of its own in the page's log; the writer merges nothing after it into it. Its mentions are claimed by nobody, as a restore's are, so they notify nobody (question 4). The versions API and the history panel say how the agent was reached and the token's name. A guest who isn't told an author's name isn't told their token's name either. The key stays on the server.

**Changes name blocks by id and hash.** `syncBodies.edit` puts blocks in one of three places: at the end, after a block, or in place of a run of top-level blocks. `get_page` gives each block's id and a 16-character hash of its JSON; a change names the blocks it touches with their hashes. If any differs, nothing is written and the agent is told to read the page again. New blocks have fresh random ids from the agent reader (decision 0080). At the end, a page that is only one empty paragraph is replaced. Taking every block away leaves one empty paragraph. One change holds at most 2,000 blocks.

**The tools** (`apps/server/src/agent/tools.ts`) are plain functions of (caller, input):
- **Read:** `whoami`, `search`, `listPages`, `getPage`, `getDatabase`, `getRows`.
- **Write:** `createPage`, `editPage`, `movePage`, `createRow`, `updateRow`.
- **Trash:** `trashPage`, `trashRow`.

How each works:
- **The caller:** `callerOf` looks up the person's membership and role for every call, so a removal stops the next call.
- **Levels:** a caller has one of three levels: read; read and write; read, write and trash. Each write and trash tool checks it first.
- **Access:** a page is reached through `loadPageAccess`, in the caller's workspace and not in the trash. A refusal says the page "doesn't exist or can't be reached", or "can't be changed", never which.
- **Private pages:** if the caller says Private pages aren't allowed (the workspace's own key or endpoint, unless the person agreed: question 2), they read as missing, are left out of lists and search, and can't be made.
- **Lists:** they use `READABLE_PAGES_SQL` and page by a cursor of (sort key, id).
- **Reading text:** it goes through the page service (`Bodies.read`), so a read sees the agent's own last change.
- **Rows:** cells are the stored values; formulas, rollups and relations stay on devices (question 5).
- **Markdown from a model:** it is read twice. The first read learns which people, pages and attachments it names; those are looked up together. The second read uses the answers: a mention only of a member, or a guest the person may know of; a page link only to a page they can read; an attachment only of that page; an image only if the page already shows it.
- **Pages and rows:** they are written through `applyUpload` as the person (a guest through their own `guest_page` rows), with operation ids from the caller's idempotency key. A retry sends the same change and is answered from the write ledger, so nothing happens twice, and a page or row made by a key keeps its place on a retry. A new page's id is derived from the key and its text, so the same key with other text is refused too. A trash sends the same value every time (the server sets the time), and a retry is answered from the ledger before the page, now in the trash, is looked up. The same key with a different change is refused.
- **The activity list:** each write that isn't page text goes in `app.agent_action` in the same transaction, once. It is kept 90 days, swept daily.

Migration 0031 adds `agent` to the kind CHECK, requires an agent version's note to have a known way in and a key, and makes `app.agent_action`, indexed by page so deleting pages doesn't scan it. The table isn't published to devices and no upload writes it.

## Alternatives considered

- **Keep the page before an agent's change, as for a restore.** Then restoring that version undoes the agent, but the history shows nothing of what the agent wrote, and several changes in a row make several versions that each hold some of the agent's text. Kept after, each version reads as what the agent left.
- **One version for each change.** An agent that writes a section a paragraph at a time would fill the history. Joining changes through the same chat or token for ten minutes matches how people's edits are kept.
- **A whole-page hash for each change.** Simpler, but anyone typing anywhere on the page would refuse the agent's change to another part. Hashing only the blocks named refuses only real conflicts.
- **Positions instead of ids.** A paragraph added above would move the agent's change to the wrong block.
- **Making body edits idempotent too.** A retried change at the end or after a block adds its text twice: the block after which it goes reads the same. Changes in place of blocks are refused on a retry, since their hashes changed. Retries come from chat's Apply, which is clicked once, and from MCP clients, which retry rarely; when the page service takes a change but can't confirm it was saved, the tool says so and asks the agent to read the page before trying again. A ledger for body edits can come later if this turns out wrong.

## Consequences

- History shows an agent's changes apart from people's, and restoring the version before them undoes them.
- Chat and MCP share the tools and their access tests; PR 2c wires chat to them, PR 3 the MCP server.
- `createPage` writes the new page's body directly, as templates do. The first agent change to it keeps that body as an `edits` version.
- Next decision record: 0082.
