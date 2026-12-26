# M6 demo: the MCP server

The third part of M6: connect an AI tool of your own to the workspace with a token, and watch its changes arrive as yours, marked as the tool's. You play **Olu** (owner) and **Mel** (member). Any MCP client that can send a header works; the script uses Claude Code.

## Set up

As in the [inline assist demo](m6-inline-assist.md#set-up). The app is at `http://localhost:4320`, and `/mcp` is proxied to the API like `/api`. Make a page **Plan** with a few lines and a database **Tasks**, and invite Mel as a member.

## Script

1. **Off by default.** As Mel, **Settings → Connected AI tools** says the workspace doesn't let members connect their own AI tools. `curl -i -X POST http://localhost:4320/mcp` answers 401 with a `WWW-Authenticate: Bearer` challenge.
2. **Turn MCP on.** As Olu, open **Settings → AI** and tick **Let members connect their own AI tools**. It's a switch of its own: AI can stay off. **Connected AI tools** can make access keys straight away.
3. **Make an access key.** As Mel (reload, or come back to the tab), open **Settings → Connected AI tools**. Name it "Claude Code", choose **Read and write**, keep 90 days, and **Make key**. The key is shown once, selected, with **Copy**. Below it the screen says where to connect: `http://localhost:4320/mcp`.
4. **Connect.** In a terminal: `claude mcp add --transport http workspace http://localhost:4320/mcp --header "Authorization: Bearer fw_…"` with Mel's key, then start `claude`. Its MCP list shows the workspace's tools: `whoami`, `search`, `list_pages`, `get_page`, `get_database`, `get_rows`, `summarize_rows` and the writers, and no trash tools, since the key is read and write.
5. **Read.** Ask Claude Code "who am I in the workspace, and what does the page Plan say?" It calls `whoami` (Mel, member, write) and `search` then `get_page`.
6. **Write.** Ask it to add "Ship on Friday" to the end of Plan. Mel's open Plan shows the line within a moment. **History** shows a version made through MCP by "Claude Code", as Mel.
7. **Rows.** Ask it to add a task "Write the demo" to Tasks. The row appears; `SELECT via, token_name, action FROM app.agent_action ORDER BY at DESC LIMIT 1` says `mcp`, `Claude Code`, `create_row`.
8. **Private stays out of reach of others.** Ask it to make a private page "Mel's notes": it's in Mel's Private pages, and Olu doesn't see it.
9. **Levels.** Make a **Read** key and connect a second server with it: its list has only the readers.
10. **Switch off.** As Olu, untick **Let members connect their own AI tools**. Claude Code's next call is refused (403, "MCP is off in this workspace"). Tick it again and the same key works.
11. **Revoke.** As Olu, in **Settings → Connected AI tools**, under **Everyone else's**, revoke Mel's "Claude Code". Its next call gets 401.
12. **Limits.** With the Read key from step 9 (Mel's other one is revoked): `for i in $(seq 1 61); do curl -s -o /dev/null -w '%{http_code} ' -X POST http://localhost:4320/mcp -H "Authorization: Bearer fw_…" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'; done` prints sixty 202s and then a 429, and `curl -i` then shows `Retry-After`.

## What to check

- `SELECT kind, calls FROM app.api_call_count ORDER BY minute DESC LIMIT 2` counts this minute's requests for the token and the workspace.
- The server's log never has a token in it: `grep fw_ ` on it finds nothing.
- On staging, `https://<site>/mcp` works the same, through Caddy.
