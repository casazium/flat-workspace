# M6 demo: AI and MCP

The M6 demo, for partners on staging: AI where a team writes, its cost in view, and the team's own AI tools reading and changing the workspace as the person who connected them. You play **Olu** (owner) and **Mel** (member), in two browser profiles. Each step links to the demo of the part it comes from, which has the details.

## Set up

On staging, AI needs two settings, then a redeploy ([sign-in.md](../../deploy/sign-in.md#ai)):
- `AI_ANTHROPIC_KEY`, for managed AI. Without it, the workspace isn't offered **Managed by us**.
- `AI_KEY_KEY`, for step 4's own key. Without it, a workspace can't save a key of its own.

Free has no managed AI, so comp the fresh workspace first: `node apps/server/src/admin/bin.ts plan <workspace> team` in the server container. As Olu, in that workspace, invite Mel as *member*. Make a page **Plan** with a few lines and a database **Tasks**. Have Claude Code installed on the demo machine for steps 6 and 7.

## Script

1. **Ask AI.** As Olu, open **Settings → AI**: a new workspace has AI on, **Managed by us**. As Mel, select a sentence on Plan and choose **Ask AI**, then **Improve writing**. The panel says the answer comes from Claude, through the workspace's managed AI. The answer streams into the panel; the page doesn't change until **Accept**, and one undo takes it back. Details: [inline assist](m6-inline-assist.md#script), steps 2 to 7.
2. **Chat, with Apply.** As Mel, choose **Chat** and ask what Plan says. The answer cites **Plan**. Ask for a line at its end: a card shows exactly what would change, and Olu's open Plan stays as it was until Mel chooses **Apply**. Ask to rewrite the first line, and type into it before applying: Apply says the page changed and writes nothing over it. Open **Tasks** and ask for a row: **Apply** adds it. Details: [chat](m6-chat.md#script), steps 1 to 7.
3. **Nothing is kept.** Close Mel's tab and open the app again: the conversation is gone. The server keeps usage, not words.
4. **The AI screen.** As Olu, on **AI**: where requests go (**Managed by us**, **Your own Anthropic key**, or an AI service the team runs), the model, this server's cap and the workspace's own, and the month's requests by person, with **Download as CSV**. Choose **Your own Anthropic key**, paste one, **Check** it and save it, then go back to **Managed by us**, which forgets it. Set this month's limit a little above what was spent: Olu's **Inbox** says so when answers pass 80%, and again at 100%, once each. A limit so close that the next request is refused goes straight to the 100% notice. Details: [inline assist](m6-inline-assist.md#script), steps 1, 8 and 9, and [chat](m6-chat.md#script), step 10.
5. **Agent edits.** Open Plan's **History**: the line Mel applied is a version of its own, made through chat, as Mel. Restoring the version before it undoes it. Rows, moves and trash have no history, so they go in an activity list: on Mel's **Connected AI tools** screen, under **What AI tools did**, the row from step 2 is listed as made through Chat, and after step 6, what the tool did, with the key's name (**Refresh** brings it up to date). As Olu, **Everyone's** shows Mel's too, with Mel's name. A page in someone's Private section is never named there, not even to Olu.
6. **An access key and Claude Code.** As Olu, on **AI**, tick **Let members connect their own AI tools**. As Mel, open **Settings → Connected AI tools**, make a **Read and write** key named "Claude Code", and copy it. In a terminal, `claude mcp add --transport http workspace https://staging.example.com/mcp --header "Authorization: Bearer fw_…"`, then ask Claude Code who Mel is in the workspace, and to add "Ship on Friday" to Plan. The line appears in Mel's open Plan, and **History** shows it by "Claude Code", as Mel. As Olu, untick it: Claude Code's next call is refused. Tick it again. Details: [the MCP server](m6-mcp.md#script), steps 2 to 11.
7. **Connecting by OAuth.** Add a second server with no header, `claude mcp add --transport http workspace2 https://staging.example.com/mcp`, and run `/mcp` in Claude Code to authenticate. The browser opens the consent screen: Mel chooses the workspace, the level and how long, and **Connect**. The connection is listed in **Settings → Connected AI tools** as a connected app, and its changes show in history marked "(connected app)". Details: [OAuth](m6-oauth.md#script), steps 2 to 6.
8. **Take it back.** As Olu, in **Settings → Connected AI tools**, under **Everyone else's tokens**, revoke Mel's "Claude Code" token: its next call is refused. Then remove Mel from the workspace on **Members**: the connection from step 7 stops too, and goes from Olu's **Tokens** list.

`staging.example.com` stands for the staging address, as in the [deploy docs](../../deploy/sign-in.md).

## What it doesn't show

- **Connecting Claude's connectors and ChatGPT,** which need a public address and their own setup: [the hand check](../../deploy/sign-in.md#connecting-ai-tools-by-oauth-hand-check).
- **A team's own endpoint,** which needs a server of the team's on the internet; its address rules are on the [security page](../security.md#the-endpoint-fetcher).
- **Where data goes in each mode, and what AI can be tricked into:** the [security page](../security.md#ai-what-is-sent-where-and-what-is-kept).
