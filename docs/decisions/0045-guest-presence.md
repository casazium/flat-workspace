# 0045: Guests don't see other guests' presence

- Status: accepted
- Date: 2026-12-10
- Evidence: M2 PR 14d's acceptance list (`docs/design/m2-acceptance.md`), which found presence unfiltered by role; `apps/sync/src/presence.ts`, `apps/sync/src/server.ts`; `apps/sync/src/guest-presence.test.ts`; `apps/web/e2e/guest-isolation.spec.ts`, which fails with the filter off.

## Context

Guests see no other guest (decision 7 of the M2 plan): the rows give a guest the workspace's owners, admins and members, never other guests. Presence didn't follow the rule. Hocuspocus sends each page's presence to every connection on it, and `apps/sync` kept presence only from link viewers (PR 6b). Two guests with the same shared page open received each other's state, which the server stamps with the user's id and name.

The app doesn't draw presence yet, but it sends and receives it, and anyone reading the socket could see who the other guest was.

## Decision

1. **A guest is sent no other guest's presence.** Owners, admins and members see everyone, guests included; guests see them, and their own state.
2. **The filter rewrites each presence message a guest is sent,** in the same place as the link viewers' filter (`Connection.send`), so the snapshot a connection gets as it opens is filtered too. It copies the kept entries byte for byte and refuses to send a message it can't read.
3. **Which clients are guests' is recorded per page** when each connection publishes its first state, before that state is applied or sent on. A connection knows whether its user is a guest from when it authenticates (`isGuest`, a query on the membership).
4. **A role change is followed at the next access notice,** when `apps/sync` checks the connection again: its own flag and its client's record both change. Presence another guest already holds stays until that client sends again.

## Alternatives

- **Drop all presence for guests.** Simpler, but guests working with members would lose them too.
- **One message per recipient from the awareness state,** rather than rewriting the broadcast. It needs Hocuspocus's internals more deeply; the rewrite needs only the wire format, which the tests pin.
- **Leave it and document it.** It contradicts the rule the rows already enforce, and the fix is small.

## Consequences

- One query more per connection as it opens, and one per recheck.
- Messages to guests are parsed and sometimes rebuilt; members' and link viewers' handling is unchanged.
- The filter depends on Hocuspocus 4.9's message layout; `guest-presence.test.ts` builds messages with Hocuspocus's own encoder, so an upgrade that changes it fails there.
