# M2 acceptance: which tests show each item

Each acceptance item from [the M2 plan](m2-sync.md#acceptance-from-the-proposal), and its PR 14 end-to-end list, with the tests that show it. End-to-end tests (`apps/web/e2e`) run in Chromium and WebKit against all four services and Postgres in CI; the others run against Postgres and, where they say so, the real PowerSync service. Line numbers are where each test starts, as of M2 PR 14d.

## Rows sync with permission scopes

The page tree, members and shares, each scoped on the server by `powersync/sync-config.yaml`.

- `apps/server/src/powersync.test.ts`, against the real PowerSync service:
  - :130 a member gets the workspace, everyone in it, its pages and shares, and their own Private page, not others';
  - :144 a guest gets their shared pages as guest rows and the people they may see, never other guests;
  - :160 owners and members get the workspace's links, never a token's hash;
  - :189 a person in no workspace gets only their own profile;
  - :200 a token made for page bodies, or none, is refused.
- `e2e/rows.spec.ts:30` a page made and renamed in one browser shows in another's sidebar without a reload.
- `e2e/private.spec.ts:84` another member never gets a Private page, in the sidebar or by its address; `:136` nor the owner or an admin; `:149` nor a guest, even with a share made after it.
- `packages/access/src/property.test.ts:171` the guest table, updated change by change, stays equal to the rule over random sequences.

## Two clients merge offline edits

- `e2e/offline.spec.ts:122` two browsers rename, move and create pages offline, and converge once both reconnect.
- `e2e/offline.spec.ts:154` two offline moves that together make a cycle: the later is refused and listed, and both browsers agree.
- `e2e/offline.spec.ts:214` the same page renamed offline in both browsers takes the later upload's title in both.
- `e2e/m1.spec.ts:90` page text: an edit made offline is kept and merges with an edit made meanwhile.
- `e2e/writes.spec.ts:32`, `e2e/private.spec.ts:160`, `e2e/guest.spec.ts:123` pages made offline reach the server when the network returns.

## Guest rules are enforced on the server

- **Rows:** `apps/server/src/powersync.test.ts:144`; `e2e/guest-isolation.spec.ts:127` a guest can't read an unshared page by its id through `apps/sync`, PowerSync or the API (`:115` shows the same probes reach a shared page); `:150` a guest gets no other guest.
- **Page bodies:** `apps/sync/src/access.test.ts:50` a guest opens a shared page and those under it, at the share's level; `:128` a share to one guest doesn't open the page for another, or a sibling; `e2e/guest.spec.ts:87` a view-only guest can't change the page.
- **Writes:** `apps/server/src/upload/apply.test.ts:282` everything a guest may not do is refused, directly against the endpoint; `:322` a guest can't write another user's guest row; `e2e/guest-isolation.spec.ts:161` a guest can't make a top-level page, in the app or through the API.
- **Presence:** `apps/sync/src/presence.test.ts:62` each person shows under the name and id from their token, whatever they claim; `:118` and `:139` a connection without a user (a link's viewer) sends and gets no presence; `apps/sync/src/guest-presence.test.ts:93` a member sees every guest and each guest the member, but no guest another; `:138` nor in the presence a guest gets as they open the page; `:190` a role change is followed at the next notice; `e2e/guest-isolation.spec.ts:174` the same in the browser ([decision 0045](../decisions/0045-guest-presence.md)).

## Revocation purges rows, page copies and open connections

- **Open connections:** `apps/sync/src/revocation.test.ts:76` a removed member's connection closes and is purged; `:110` edit to view closes with 4430, reports unsent edits and reopens view only; `e2e/access.spec.ts:64` a member removed with a page open loses it at once.
- **Rows and page copies, guests:** `e2e/guest-isolation.spec.ts:174` stopping a share closes the guest's open page and leaves no copy on their device; `:185` also when their app was closed; `e2e/share.spec.ts:55` the pages inside a shared page go too.
- **Rows and page copies, members:** `e2e/members.spec.ts:97` removing someone takes the workspace from their open app; `e2e/rows.spec.ts:45` a member removed while the app is closed finds nothing of the workspace on the device; `apps/server/src/powersync.test.ts:229` the rows leave the device and come back on rejoining.
- **Not blocked by a stuck upload:** `e2e/offline.spec.ts:176` a member with a change the server never takes at the head of their queue still loses the workspace (Chromium only: Playwright's WebKit can't intercept that upload); `apps/web/src/rows/upload.test.ts:140` a request the server won't take is retried, then listed, and the queue moves on.
- **Read-only link viewers:** `e2e/links.spec.ts:96` a revoked link closes its open page and doesn't open again; `:145` turning links off closes an open viewer, and turning them on opens the link again; `apps/sync/src/links.test.ts:106` and `:119` the same in `apps/sync`.
- **Edit to view keeps unsaved text:** `e2e/offline.spec.ts:232` (dropped while offline) and `:257` (while connected).

## Decision 0006's conditions

1. **Browser measurement:** PR 1's measurement of `@powersync/web` ([spike log](../spikes/spike-b-row-sync.md), section 7), rerun on the real stack in PR 14d (`apps/web/bench/rows.bench.ts`, same section). Not run in CI.
2. **Scheduled compaction:** `apps/server/src/compaction.test.ts:274` schedules defragmentation at 02:30 and the measure at 04:00 UTC; `:197` the nightly sequence brings first sync back to one operation per row.
3. **Server-side write authorization:** `apps/server/src/upload/apply.test.ts:282`; `e2e/writes.spec.ts:59` a refused rename is listed under "Couldn't save" with its reason.
4. **The revocation caveat documented:** the [security page](../security.md), "What removing access can't do".
5. **Unique local database names:** `apps/web/src/rows/browser.test.ts:68` each user's database is opened by user and install; `e2e/rows.spec.ts:65` two people on one browser keep their rows apart.

## Sign-in

- **Emailed codes:** `e2e/accounts.spec.ts:12` signing out and back in with a new code finds the same workspace; `:27` a wrong code is refused, and an address with no account gets no mail.
- **Google:** `apps/server/src/google.test.ts:136` and `:149` against a stand-in for Google. Checked by hand on staging, as [the demo script](../demos/m2-sync.md) says in step 10.

## Checks and coverage

CI's `check` job runs typecheck, test policy, boundaries, the license audit, the clean-room check and every package's tests with its coverage thresholds; `e2e` runs the browser tests above.
