# M7 PR 6b: sessions and sign-in

Status: **built**, 2026-12-17; the plan was reviewed and changed for it (what changed is under "The review"). Follows [the security review](../security-review.md) (M7 PR 6), "Left for later PRs". This PR takes the session rows only. The changes to signing in by code become **PR 6e**, since they're independent and carry the riskiest change of behaviour; one secret per token audience and OAuth clients' grant types become **PR 6f**, since they change the deployments' settings and add a migration.

## What's wrong today

From the review, verified against the code:

1. **Signing in again leaves the old session valid** (V7.2.4). Better Auth makes a new session at each sign-in and replaces the cookie, but never ends the session the browser had. A copied cookie survives the person signing in again, including the fresh sign-in that deleting an account asks for.
2. **Nobody can see or end their other sessions** (V7.5.2), and the operator can't either, short of SQL (V7.4.5). After a lost laptop, its session runs its 7 days.
3. **Sync tokens outlive sign-out** by up to 15 minutes, and open page connections stay open (V7.4.1).
4. **Better Auth's answers reach the browser unfiltered** (V15.3.1): `get-session` returns the session's token, IP address and user agent, and code sign-in returns the token. The app reads neither answer.
5. **No idle limit** (V7.3.1): a session lasts 7 days from sign-in whatever happens.

## What changes

### Sessions

- **Signing out tells apps/sync.** `forward` reads the session before passing `/sign-out` on, and after Better Auth has deleted it sends an access notice for its account, so the browser's page connections close at once instead of when their tokens expire.
- **Signing in ends the session the browser had.** After a successful code or Google sign-in, `forward` deletes the session named by the cookie the request came with, if it belongs to anyone, and sends an access notice for its account so apps/sync re-checks. Before forwarding a sign-in, `forward` reads the session the incoming cookie names with Better Auth's own `getSession`, which checks the cookie's signature; after a successful sign-in it deletes that session by id. Success is a new session cookie on the answer, not the status: Google's callback answers with a redirect either way. A forged or stale cookie names no session, so it ends nothing. Two tabs signing in at once both end the same old session, and the first new one stays valid; it shows in the list.
- **A list of your sessions, and ending them.** New routes, each for the signed-in account only:
  - `GET /api/account/sessions`: each session's id, when it began, when it ends, a short description of the browser from its user agent ("Firefox on macOS"; the raw string is not returned), and whether it's this one. No token, no IP address.
  - `DELETE /api/account/sessions/:id`: ends one of your own; someone else's id answers as a missing one (404).
  - `POST /api/account/sessions/end-all` with `{ "keepThis": true | false }`: "sign out everywhere else", or everywhere.

  Ending the session this request came with, by either route, also expires its cookie. Expired sessions aren't listed.

  No recent sign-in is asked for: ending sessions only takes access away, and the person who needs it most is the one whose cookie was copied. Each sends an access notice for the account.
- **The account screen** gets "Where you're signed in", above "Delete your account": the list, "Sign out" on each other session, and "Sign out everywhere else".
- **`admin sign-out <email>`** ends every session of one account; **`admin sign-out --all`** ends everyone's, for after a suspected leak. Both send notices. Sessions in the database are the only state, so this works without restarting anything.

### Sync tokens

- Person tokens from `/api/session/token` carry the session's id (`auth.session.id`, never its token, which is the bearer secret) as a new claim, `sid`, which packages/tokens issues, verifies the shape of and returns. Tokens made on the server (imports, restores, chat and MCP agents) have no browser session and carry none; the browser can only ever get tokens with one.
- apps/sync, on connect and whenever it re-checks a connection (an access notice for its user), checks the `sid` names a live session of the token's own user (`id = sid AND "userId" = sub AND "expiresAt" > now()`), and closes the connection with EXPIRED (4401), so the app asks for a new token, gets a 401 and goes to sign-in. Ending a session, signing out, signing in elsewhere ending it, or the operator ending it, therefore closes that browser's page connections within a notice's delay, and a token minted before can't open new ones.
- **The app shows it.** A page closed with EXPIRED asks for a new token, and `/api/session/token` answers 401. The sync client used to retry that forever, showing "Connecting…"; found while building this, it now stops the page as expired when the token request is refused with 401, and the editor says "Your session has ended. Sign in again to keep editing." Any other failure to get a token is still retried. This also fixes a session that simply ran out while a page was open.
- A token without `sid` is still accepted: that's every server-made token, and person tokens issued before this deploys, for their remaining 15 minutes.
- **An agent at work when its person signs out** keeps its token, at most a minute for chat and up to its lifetime for MCP; an MCP token is the person's own API token, revoked on the Tokens screen, not by signing out.
- **PowerSync** verifies its own tokens and can't ask our database, so a PowerSync token keeps working for up to 15 minutes after its session ends; it can read rows, never write (writes go through apps/server, which checks the session). This stays documented.

### Better Auth's answers

- **`get-session` is no longer forwarded.** Nothing in the app calls it; our own routes read the session server-side.
- **Code sign-in answers `{}`** with its cookie; the token in the body is dropped.

### Idle limit: none, decided

A session ends 7 days after sign-in, and that stays the only limit. An idle limit short enough to matter (hours) would sign people out between working days in a tool they open daily, and one of several days adds little to a 7-day absolute limit. NIST SP 800-63B sets no idle limit at AAL1. What protects an unattended device is signing out, which ends the session and now its page connections, and the list of sessions. Recorded as an accepted risk for V7.3.1, not as met. This reverses the review's "An idle limit is part of PR 6b". Better Auth has no idle option either: one would need tracking of last use, which turning refresh off removed.

## Tests

Three suites in every test file, as always. Each fix gets a test that fails without it:

- signing out closes the account's open page connection (with 4401);
- signing in again ends the old session, by code and by Google; a failed Google callback and a cookie with a bad signature end nothing;
- the list shows only the account's own live sessions, without tokens or IPs; ending another account's session is a 404; ending the current one expires its cookie; end-all with and without keeping this one; each sends a notice;
- packages/tokens: `sid` issued, returned, refused when malformed;
- apps/sync closes a connection whose session ended, with 4401; refuses a new one with an ended session's token, an expired session's, or another user's session's; still accepts a token without `sid`;
- `get-session` is a 404; the sign-in answer has no token;
- `admin sign-out` for one account and `--all`;
- e2e: sign in on two browser contexts, end the other from the account screen, and the other lands on sign-in.

## The review

An independent review of the first draft found, and this draft takes in: signing out sent no notice, so it wouldn't have closed connections; the close code for an ended session must be EXPIRED, not REVOKED, or the app treats it as lost access instead of signing out; `sid` must be the session's id, checked against the token's user; sid-less tokens are permanent for server-made ones, not transitional; Google's callback succeeds and fails with the same status; ending the current session must expire its cookie; and the idle-limit decision is an accepted risk, not met. It also found that the sign-in code changes as drafted had holes (reusing a code extends it indefinitely, a total cap per address is still a lockout, IPv6 needs /64 grouping, and codes stored hashed before the switch would fail). Those move to PR 6e, to be planned again with these in.

## Docs

security-review.md (statuses of V7.2.4, V7.3.1, V7.4.1, V7.4.5, V7.5.2, V15.3.1 and the threat model), security.md ("Signing in and sessions" for owners), decision 0018's addendum for the Better Auth settings, tasks.md.
