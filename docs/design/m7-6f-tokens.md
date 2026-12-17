# M7 PR 6f: a key per token audience, and OAuth grant types

Status: **built**, 2026-12-17 ([decision 0096](../decisions/0096-token-keys-and-grant-types.md)); the plan was reviewed and changed for it ("The review", below). Follows [the security review](../security-review.md): its "Left for later PRs" rows for 6f, V9.2.4 and V10.4.4, and the threat model's "Someone who can read PowerSync's settings".

## What's wrong today

1. **One secret signs every token.** `TOKEN_SECRET` signs tokens for three audiences: page bodies (`flat-workspace-sync`, verified by apps/sync), read-only links (`flat-workspace-link`, apps/sync and apps/server), and rows (`flat-workspace-powersync`, verified by PowerSync). PowerSync's entrypoint encodes that same secret as its key ([decision 0024](../decisions/0024-powersync-deployed.md)). So whoever reads PowerSync's environment can sign a page-body token for any user, and apps/sync can sign PowerSync tokens. Every token names one audience and every verifier checks it, so a token can't be replayed elsewhere, but one key still mints them all.
2. **A client's grant types aren't kept.** An OAuth client that registers with `grant_types: ["authorization_code"]` is told so in its registration answer, but isn't stored that way. It gets a refresh token anyway, and the refresh grant works for it. Clients named by a metadata document aren't asked at all.

## What changes

### A key per audience

- **PowerSync gets a secret of its own,** `POWERSYNC_TOKEN_SECRET`. apps/server signs PowerSync tokens with it, and PowerSync's entrypoint encodes it, not `TOKEN_SECRET`, as its key. PowerSync's container gets only it. apps/sync never sees it.
  - apps/server requires it in production: at least 32 characters, neither development secret, and equal to neither `TOKEN_SECRET` nor `AUTH_SECRET`. Production also refuses `DEV_POWERSYNC_SECRET` as `TOKEN_SECRET`. In development it defaults to a second development secret, `DEV_POWERSYNC_SECRET`. apps/sync refuses to start in production if it is given `POWERSYNC_TOKEN_SECRET`, so "apps/sync never sees it" is checked rather than hoped.
  - Every place that sets PowerSync's key or signs a PowerSync token changes:
    - the dev and e2e PowerSync (`spikes/row-sync/docker-compose.yml`, both `PS_JWT_KEY`s);
    - the staging and Coolify compose files (the `&powersync-env` anchor, so the compactor too);
    - `powersync.sh`, `powersync/service.yaml`'s comment, `.env.example`, the Dockerfile comment, both READMEs, and `tools/zap/scan.sh`'s generated `.env`;
    - the five server tests that sign PowerSync tokens with `DEV_SECRET` (`powersync*.test.ts`), and the forged key in `powersync.test.ts`;
    - [decision 0024](../decisions/0024-powersync-deployed.md), which says one secret signs both.
  - Coolify generates it like the other secrets (`SERVICE_PASSWORD_64_POWERSYNCTOKEN`), so deploying there needs nothing by hand. The VM stack's `.env` needs a new line; the staging README says so, and `docker compose` refuses to start without it.
- **Page-body and link tokens get keys of their own,** derived from `TOKEN_SECRET` by HKDF-SHA256 with the audience as the label, inside `packages/tokens`. A page-body token's signature doesn't verify as a link token's, even before the audience is checked. apps/sync still verifies both, so it still holds `TOKEN_SECRET`.
- **How `packages/tokens` does it:**
  - `issueToken` and `verifyToken` keep their `secret` option, meaning the service's secret for that audience.
  - The mapping from audience to key is closed. The sync and link audiences get derived keys. PowerSync's uses its secret as given, since PowerSync reads its key directly. Any other audience is a RangeError, so a new one can't quietly share a key.
  - `verifyToken` checks the algorithm and the audience, read from the not-yet-trusted header and payload, before the signature. A token for another audience still fails with "wrong audience". apps/sync relies on that error to try a link token as one, and would otherwise refuse every link viewer with "bad signature". Nothing is trusted until the signature checks out.
- **At deploy,** tokens signed before it stop verifying:
  - **page-body tokens:** apps/sync closes with 4401 and the app fetches a new token, as it does for an expired one;
  - **PowerSync tokens:** PowerSync's client fetches new credentials on a 401;
  - **link tokens:** the viewer kept the token it was first given until near its expiry, so it would reopen with the dead token three times and ask for a reload. It now marks the held token stale when a page is refused for its token or a file with 401, so the next connect or fetch asks the server; callers at the same moment share one request. (The plan first had the socket ask for every connect after the first; the code review found that would spend the server's 30 lookups a minute per address on ordinary page moves, so it was changed.)
  - apps/server and apps/sync restart together (one `docker compose up`). If they didn't, a page could run out of reopens and show "signed out" until reloaded, so the deploy notes say so.
  - PowerSync's client asks `fetchCredentials` again when PowerSync refuses its token. Confirmed in the SDK's source: `@powersync/shared-internals` 1.6.1, `AbstractRemote.js:120` (requests) and `:227` (the sync stream), drops its credentials on a 401. Rotating a key in a test would need a second PowerSync.
  - No token lives past an hour.

V9.2.4 becomes "one key per audience", and the threat model's PowerSync line is closed: reading PowerSync's settings gives a key for row tokens only.

### Grant types kept and enforced

- **A registered client's grant types are stored:** a new `grant_types` column on `app.oauth_client`. It defaults to both, for clients registered before this: what they asked for wasn't stored, so one that registered with `authorization_code` alone keeps getting refresh tokens, as it has, until it registers again. Registration still defaults to both when the client names none.
- **A metadata document's `grant_types` is read.** A document can be shared by several authorization servers, so it may list grant types we don't offer. We keep the ones we know, as RFC 7591 §2 allows ("reject or replace"). It must include `authorization_code` or it's refused. Registration keeps refusing unknown grant types, as it does today.
- **Both default to both** when `grant_types` is absent. RFC 7591 §2 defaults it to `authorization_code` alone. We deviate on purpose: clients that registered, or whose documents say nothing, were given refresh tokens until now, and MCP clients rely on them. The decision record says so.
- **Fixed when the person approves.** `Client` carries its grant types; `findClient` reads them from the database and `clientOfDocument` from the document. The approval's code records whether its client may refresh (`oauth_code.refresh`), and the connection made from it records the same (`api_token.refreshable`). A client changing its document later doesn't change a connection already made.
- **The schema (migration 0041):**
  - `oauth_client.grant_types` (both by default, checked to be one of the two allowed sets);
  - `oauth_code.refresh` and `api_token.refreshable` (true by default);
  - `oauth_grant_token.refresh_hash` made nullable. A grant without one has `refresh_expires` equal to its access token's end, so pruning still finds it.
- **Without `refresh_token`:**
  - the token answer has no `refresh_token`, which RFC 6749 allows;
  - no refresh token is stored;
  - the refresh grant is refused with `unauthorized_client`. The client can't hold one, so in practice this guards against a stored row from before.
  - The connection itself ends with its access token, an hour later. Each approval makes a connection, and live ones count toward the 25 a person may have in a workspace (`MAX_TOKENS`). A connection that lasted its 7 to 365 days with no way to refresh would fill that within a day of hourly approvals. An ended one doesn't count, and is swept as any other.
- **Connections made before this** are `refreshable` (the column's default), as they were told.

V10.4.4 becomes Met.

## Tests

Three suites in each file; each change gets a test that fails without it:

- **tokens:**
  - a token for each audience verifies only with its own key;
  - a sync token re-signed with the link key, or with the raw secret, fails;
  - a PowerSync token verifies with the PowerSync secret as given, and fails with `TOKEN_SECRET`;
  - the derived keys differ per audience and are stable.
- **config:**
  - `POWERSYNC_TOKEN_SECRET` is required in production, refused when short, when it's the development one, or when it equals `TOKEN_SECRET`;
  - development defaults it.
- **apps/server:**
  - the PowerSync token endpoint signs with the PowerSync secret;
  - link tokens still open a link page (apps/sync) and read its rows (apps/server).
- **apps/sync:** a token signed the old way (raw `TOKEN_SECRET`) is refused with 4401; a link token still opens a link page (the "wrong audience" fallback); config refuses `POWERSYNC_TOKEN_SECRET` in production.
- **web:** after a refused link token, the next connect fetches a new one.
- **The PowerSync container:** the e2e stack's PowerSync takes the new dev key, so every e2e test that syncs rows is the check that the encoded key matches.
- **OAuth:**
  - registration with only `authorization_code` is stored so;
  - its token answer has no refresh token, and a refresh is refused `unauthorized_client`;
  - its connection ends with the access token and stops counting toward the 25;
  - one with both still refreshes;
  - a metadata document with `grant_types: ["authorization_code"]` behaves the same, one with `["authorization_code", "client_credentials"]` keeps the first, one with `["refresh_token"]` alone or `["implicit"]` is refused, and one with none gets both;
  - a client row from before (column default) still refreshes;
  - a code made before the client changed its document keeps what it had.

## Not in this PR

- Asymmetric keys (EdDSA), which would let verifiers hold no signing key at all. apps/sync verifying page-body tokens with `TOKEN_SECRET` is in the same trust zone as apps/server, which issues them.
- Rotating `TOKEN_SECRET` without a blip: a second, older key accepted for an hour. Not needed while a deploy's blip is one reconnect.

## The review

An independent review of the first draft found, and this draft takes in:
- **Link viewers would all have failed.** apps/sync tries a link token only after "wrong audience", and per-audience keys would have failed the signature first.
- **The schema can't hold a grant without a refresh token.**
- **Hourly re-approvals would fill the 25-connection limit.**
- **It missed callers and files:** five server tests and a forged key; both `PS_JWT_KEY`s; the ZAP `.env`, `.env.example`, Coolify's README, the Dockerfile and service.yaml comments, and decision 0024.
- **The link viewer wouldn't recover without a reload.**
- **Configs were too loose:** production should refuse either development secret in either variable, PowerSync's secret equal to AUTH_SECRET, and apps/sync holding PowerSync's secret.
- **The audience-to-key mapping should be closed.**
- **On OAuth:** refusing documents that list other grant types would break shared documents, and the defaults deviate from RFC 7591, which should be recorded as deliberate.

It also suggested splitting the PR in two. The keys and the grant types are one PR, as 6f was defined.
