# 0113: Link viewers follow the link's maker

Status: accepted, 20 December 2026

## Context

A read-only link works only while its maker may make links ([decision 0034](0034-link-viewing.md); `packages/access`'s `linkAccess`). When a maker is removed or made a guest through the app, the same change revokes their links or hands them on, and apps/server sends a notice naming the links' pages, which closes the viewers at once. Account and workspace deletion do the same.

apps/sync, though, re-checked link viewers only at notices naming pages or a workspace, and otherwise at their next message. Viewers send almost nothing. So if a membership ever changed without the links being changed with it (an operator's edit, a change the server failed to finish), the link's viewers would go on receiving edits until their token ran out, up to 15 minutes, even though the notice naming the maker had arrived.

## Decision

- `loadLinkAccess` also says who made the link (`maker`). apps/sync keeps it with each link connection and updates it at each check, since deleting an account hands its links to an admin. Only the latest check updates it, so an earlier check answering late can't put back an old maker.
- A notice naming people re-checks the link connections whose link one of them made, as it does those people's own connections. A viewer whose link no longer works is closed and told to purge, as for a revoked link.
- Link connections whose maker isn't named are left alone.

This is a second line of defence: the app's own paths already close these viewers through the pages notice.

## Consequences

- A change to a maker's membership closes their links' viewers from the notice naming them, however it was made.
- Notices naming people are also sent when someone signs in or out or ends a session, and `admin sign-out` without an address names everyone. Each such notice now re-reads the access of its people's links' viewers: one query per viewer, at most `MAX_LINK_VIEWERS` per page.
- `LinkLevel` has a third field. The server's attachment check ignores it.
