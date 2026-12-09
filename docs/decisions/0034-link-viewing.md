# 0034: Opening a read-only link

- Status: accepted
- Date: 2026-12-09
- Evidence: `apps/server/src/links.ts`, `apps/server/src/app.ts` (`POST /api/links/open`), `apps/sync/src/server.ts` (link connections), `apps/sync/src/access.ts` (`loadLinkAccess`), `packages/tokens/src/index.ts` (`LINK_AUDIENCE`), `packages/db/migrations/0009_link_views.sql`, `apps/server/src/links.test.ts`, `apps/sync/src/links.test.ts` (M2 PR 12b)

## Context

PR 12a made links rows that devices write ([decision 0033](0033-links-as-rows.md)). Nothing could open one yet. A link is held by people with no account, so its viewers have no session, no membership and no name, and everything they reach must be decided from the link alone. `apps/sync` decided every connection from a user's token.

## Decision

1. **The link is traded for a sync token over HTTP, never sent to `apps/sync`.** The public page posts the link's token to `POST /api/links/open` in the body, which hashes it, looks it up in `page_link_token`, and asks `packages/access`'s `linkAccess` about the link's own page. It answers with a 15-minute sync token, the page's id and title. No session is read or set, and the answer is `no-store`. The link itself is never in a websocket URL, and a leaked sync token stops working within 15 minutes.
2. **Every link that doesn't open gets the same 404**: unknown, malformed, revoked, switched off, on a trashed, deleted or Private page, or made by someone who left, was removed or became a guest. A malformed token is refused before the database is asked.
3. **A link's sync token is for its own audience, `flat-workspace-link`, and names the link.** A person's token can't be passed off as a link's or back: `apps/sync` tries the people audience first, and a link token naming a person, or a person's token naming a link, decides nothing for the other. A server started without a link check refuses link tokens as expired (4401), as it does any token for another audience.
4. **`apps/sync` checks every page a link's token opens** with `loadLinkAccess`, which reads the link, its maker's membership, the workspace's switch and the page's ancestors, and gives `view` on the linked page and the pages under it only. Its connections are always read-only, so a write closes the connection (4422) and changes nothing. A refused write doesn't block the link, since its viewers share it.
5. **No presence either way.** A link's connection names no user, so PR 6b's filter on the connection's send passes it nobody's presence, and `beforeHandleAwareness` drops what it sends.
6. **At most 100 link viewers per page at once**; the next is refused with 4429. The count is checked when the token is checked and again once the page has loaded, since others may have come in meanwhile.
7. **Link connections are checked again after every access notice**, and after the listener reconnects. Which notices concern one depends on the link's page, which may be above the page it has open; link viewers send little, so checking again at their next message costs little. A notice naming the page open, or the link's own page, or the workspace, checks them at once and closes them with 4403 if the link no longer opens the page.
8. **Lookups are limited to 30 a minute per client address**, kept in the API process's memory (one API process serves a deployment). The address comes from the proxy's header, which production requires, as Better Auth's routes do. A token can't be guessed, so the limit guards the database against floods, not the tokens.
9. **The last view is written at most once an hour** (`page_link.last_viewed_at`, migration 0009). The row is synced to every member's device, so a busy link mustn't change it on every view. It shows in the workspace's list of links in 12d.

## Threat model

| Threat | What stops it |
| --- | --- |
| Guessing a link | 256 random bits; only the SHA-256 is stored; lookups are rate-limited per address |
| The link leaking from logs, history or a proxy | It travels in a POST body; the websocket carries a 15-minute token instead; the public page (12c) sends no referrer |
| A viewer writing to the page | The connection is read-only and the update gate refuses writes; tested end to end |
| A viewer seeing who else is on the page | No presence reaches a connection without a user; tested with a member's cursor |
| A viewer impersonating a member in presence | Presence from a connection without a user is dropped, even with a member's name in it |
| Reaching pages beside or above the linked one | Each page is checked against the link; a page moved out from under it closes its viewer |
| A revoked, switched-off or orphaned link staying open | Notices check link connections again and close them; the 15-minute token can't be renewed once the link is gone |
| A notice missed while the listener was down | Every link connection is checked again when the listener reconnects |
| A crowd on one page exhausting the server | 100 link viewers per page; lookups limited per address |
| Telling which links exist, or why one failed | One 404 for every failure |
| A link token used as a person's, or the reverse | Separate audiences, and each checks only its own kind |

**Not covered here:** a viewer who copies the page while the link works keeps that copy; links have no expiry or password (after the beta, per the plan); one address behind a shared proxy shares one allowance.

## Consequences

- The public page (12c) must post the token, use the sync token before it lapses, and trade again for a new one.
- A notice anywhere in the deployment makes every open link connection check again at its next message; with the cap and few messages from viewers, that is a handful of queries.
- The limiter's memory is per process. A deployment with several API processes would need it in Postgres.
- Raising the viewer cap or the lookup limit is a code change; neither is a setting yet.
