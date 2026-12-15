# 0086: The activity list on screen

- Status: accepted
- Date: 2026-12-15
- Evidence: `apps/server/src/agent/activity.ts` (`listActivity`); `apps/server/src/tokens/route.ts` (`GET /api/tokens/activity`) and `src/tokens/activity.test.ts`; `apps/web/src/ai/AgentActivity.tsx` and its test; `apps/web/src/ai/TokensScreen.tsx`; `apps/web/src/workspace/Workspace.tsx` (the Tokens link); `apps/web/e2e/mcp.spec.ts`
- Plan: [M6](../design/m6-ai-mcp.md), "Agent edits"; PR 4b

## Context

The plan says everything an agent does other than page text (pages made, moved or trashed, rows added, changed or trashed) goes in `app.agent_action`, that "the person sees their own on the Tokens screen; owners and admins see the workspace's", and that it's kept 90 days. PR 2b ([decision 0081](0081-agent-edits.md)) writes the table and sweeps rows older than 90 days each day, but no route or screen read it: the acceptance list for M6 found the gap. The proposal's acceptance names "an activity list", so it was built in PR 4b.

## Decision

**`GET /api/tokens/activity`**, beside the token routes:

- `who=mine` (the default) lists the person's own actions; `who=everyone` lists the workspace's, for owners and admins (`manageTokens`) only. A member asking for everyone's is refused with 403; guests have no tokens and no list.
- Newest first, 50 at a time, with `next`, an opaque place in the list made from the action's time, in UTC to the microsecond whatever the database's settings, and its id, so actions made at the same moment are neither missed nor shown twice. A place that isn't one, or a time that isn't one, is refused with 400.
- Each action says when, how (`chat`, or `mcp` with the token's or connected app's name), what, whose (their name; none once the account is deleted) and which page or row.
- **A page is named only to someone who may see it:** a workspace page, or the person's own Private page. The rule ignores the trash, so a page an agent moved to the trash is still named, marked as in the trash. Someone else's Private page is never named, not even to an owner or admin, who sees "a page you can't open". This matches the Private section's rule ([decision 0028](0028-private-section-and-switching.md)) that owners and admins don't read others' Private pages. A page deleted for good is "a page since deleted".
- It answers with `cache-control: no-store`, as the token routes do, and works while MCP is off: chat's actions are listed too.

**On the Tokens screen,** under the tokens, "What agents did": the person's own, and for owners and admins a choice of "Yours" or "Everyone's". "Show more" asks for the next 50 and "Refresh" asks again from the start. An answer for the list someone has just switched away from is dropped. The screen says changes to a page's text are in its history.

**The Tokens link** shows to members and up while MCP is on, as before, or while AI is available, since chat's Apply writes to the list too.

## Consequences

- Owners and admins can see which pages and rows each person's agents changed, and when, without reading any page they couldn't before.
- The list reads `app.agent_action` through the indexes PR 2b's migration already has, `(workspace_id, at DESC)` and `(user_id, at DESC)`, newest first. Actions at the same moment are put in order by id after that, which is cheap at 50 a time.
- Nothing new is stored, and no migration is needed.
