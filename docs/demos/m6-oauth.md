# M6 demo: connecting an AI tool with OAuth

The fourth part of M6 (PR 4a, [decision 0085](../decisions/0085-mcp-oauth.md)): an AI tool connects to the workspace without anyone copying a token. The tool sends you to a consent screen in the app, you choose the workspace, what it may do and for how long, and it gets tokens of its own. You play **Olu** (owner) and **Mel** (member). The script uses Claude Code, which signs in with OAuth when a server has no header set; any client that speaks MCP's 2026-07-28 or 2025-11-25 authorization works the same.

## Set up

As in the [MCP server demo](m6-mcp.md#set-up), with MCP turned on for the workspace (step 2 there). The app is at `http://localhost:4320`; `/mcp` and `/.well-known/oauth-*` are proxied to the API.

## Script

1. **Where to sign in.** `curl -i -X POST http://localhost:4320/mcp` answers 401 with `WWW-Authenticate: Bearer realm="mcp", resource_metadata="http://localhost:4320/.well-known/oauth-protected-resource/mcp", scope="read write"`. `curl http://localhost:4320/.well-known/oauth-protected-resource/mcp` names the authorization server, and `curl http://localhost:4320/.well-known/oauth-authorization-server` its endpoints: the consent screen at `/oauth/authorize`, tokens at `/api/oauth/token`, registration at `/api/oauth/register`, PKCE S256 only.
2. **Add the server without a token.** `claude mcp add --transport http workspace http://localhost:4320/mcp`, then start `claude` and run `/mcp`. It says the server needs signing in; choose to authenticate. Claude Code registers itself, or names itself by its metadata document's address where its version does that, and opens the browser at the consent screen.
3. **Sign in on the consent screen.** Claude Code opens your default browser; to see this step, copy the address into a private window (or sign out first). The page asks Mel to sign in first, and says nothing is connected until she chooses. Sign in with the email code; the page carries on with the same request. (With Google sign-in, the page comes back to the same request too.)
4. **What the screen says.** "Connect “Claude Code”?", signed in as Mel's address. The app *says* it is Claude Code, and is **not verified**: it registered itself (a client named by a metadata document shows that document's host instead, and is still not verified with a loopback address), and it sends Mel back to an app on this computer (`127.0.0.1:…` or `localhost:…`), so the screen warns that any program on the computer could have opened the page. It acts as Mel, Private pages included.
5. **Choose.** The workspace is chosen already (Mel has one). Choose **Read and write** and 30 days, then **Connect**. The browser goes back to Claude Code, which says it's connected. Ask it "who am I in the workspace?": `whoami` says Mel, member, write.
6. **It's a token.** In Mel's **Settings**, under **Connected AI tools**, "Claude Code" is listed as a connected app, registered itself, with the date. Olu sees it under **Everyone else's**. Ask Claude Code to add a line to a page: **History** shows it by "Claude Code (connected app)", as Mel.
7. **Saying no.** Add a second server (`claude mcp add --transport http workspace2 http://localhost:4320/mcp`) and authenticate it, then choose **Don't connect**. Claude Code is told access was denied, and **Connected AI tools** has nothing new.
8. **A request that can't be trusted.** Open `http://localhost:4320/oauth/authorize?client_id=cli_nobodyregisteredthis&redirect_uri=https://example.com/cb&response_type=code&code_challenge=abcdefghijklmnopqrstuvwxyzabcdefghijklmnopq&code_challenge_method=S256`. The page says it can't connect this app, with no link and no way to send you anywhere. Change `client_id` to Claude Code's and `redirect_uri` to one it registered (from the database: `SELECT id, redirect_uris FROM app.oauth_client`; a `127.0.0.1` or `[::1]` address may take any port, a `localhost` one must match exactly), and `code_challenge_method` to `plain`: now the page explains, with a link back to the app that carries the error, and still doesn't go there by itself.
9. **Stopping it.** As Olu, untick **Let members connect their own AI tools**: Claude Code's next call is refused, and so is its next refresh. Tick it again, then revoke the connection under **Connected AI tools**: its next call gets 401, and its refresh token is refused too, so it has to ask Mel again.
10. **Refresh tokens rotate.** Access tokens last an hour, so after an hour (or once you've ended its access token early with `UPDATE app.oauth_grant_token SET access_expires = now()`), Claude Code's next call refreshes. `SELECT id, rotated_at, replaced FROM app.oauth_grant_token ORDER BY created_at` then shows a new row, and the older one marked as replaced.

## What to check

- `SELECT client_kind, client_id, name, hash IS NULL AS no_secret, expires_at FROM app.api_token WHERE client_kind IS NOT NULL` lists connections, with no hash or prefix and always an expiry.
- `curl -X POST http://localhost:4320/api/oauth/token -H 'content-type: application/json' -d '{}'` is `invalid_request`: the token endpoint takes form-encoded bodies only.
- The server's log has no `fwo_`, `fwr_` or `fwc_` in it.
- On staging, the same through Caddy, and `https://<site>/oauth/authorize` comes with `frame-ancestors 'none'`.
