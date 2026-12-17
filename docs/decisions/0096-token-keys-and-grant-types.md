# 0096: A key per token audience, and OAuth grant types kept

- Status: accepted
- Date: 2026-12-17
- Evidence: `packages/tokens/src/index.ts` (`keyFor`, `verifyToken`); `apps/server/src/config.ts`, `apps/sync/src/config.ts`; `deploy/staging/powersync.sh`, both compose files, `spikes/row-sync/docker-compose.yml`; `apps/web/src/links/session.ts`, `apps/web/src/attachments/source.ts`; `apps/server/src/oauth/clients.ts`, `grants.ts`; `packages/db/migrations/0041_oauth_grant_types.sql`
- Plan: [M7 PR 6f](../design/m7-6f-tokens.md), from [the security review](../security-review.md), V9.2.4 and V10.4.4. Amends [0024](0024-powersync-deployed.md) ("one secret signs both kinds of token") and [0085](0085-mcp-oauth.md) (grant types).

## Context

`TOKEN_SECRET` signed tokens for page bodies, read-only links and PowerSync's rows, and PowerSync held it. So whoever read PowerSync's settings could sign a page-body token for anyone.

Separately, an OAuth client that registered without `refresh_token` was still given refresh tokens.

## Decision

**PowerSync has a secret of its own, `POWERSYNC_TOKEN_SECRET`.**
- apps/server signs PowerSync's tokens with it, and PowerSync's entrypoint encodes it as PowerSync's key.
- PowerSync's entrypoint refuses to start if it is given `TOKEN_SECRET`. apps/sync refuses to start in production if it is given `POWERSYNC_TOKEN_SECRET`.
- In production, apps/server refuses this secret when it is:
  - short;
  - either development secret;
  - the same as `TOKEN_SECRET` or `AUTH_SECRET`.
- Development has its own `DEV_POWERSYNC_SECRET`. Coolify generates the real one (`SERVICE_PASSWORD_64_POWERSYNCTOKEN`); the VM stack's `.env` needs it.

**Page-body and link tokens each get a key derived from `TOKEN_SECRET`,** by HKDF-SHA256 labelled with the audience. One's signature never verifies as the other's.
- The mapping from audience to key is closed: an audience without a key is a RangeError.
- `verifyToken` reads the algorithm and audience before checking the signature, so a token for another audience is still refused as "wrong audience", which apps/sync's link fallback relies on. Nothing is trusted until the signature checks out.

**Tokens made before a deploy stop verifying at once,** and each client gets a new one:
- **page bodies:** apps/sync closes with 4401, and the app asks for a token on every connect;
- **PowerSync:** its SDK drops its credentials on a 401 and fetches new ones (`@powersync/shared-internals` 1.6.1, `AbstractRemote.js:120` (requests) and `:227` (the sync stream));
- **link viewers:** a page refused for its token (4401) or a file refused with 401 marks the link's held token stale, so the next connect or fetch asks the server once; requests made at the same moment share one, since the server allows 30 a minute per address. Before this, a viewer kept its first token until a minute before it lapsed, about 14 minutes, and reopened with it until it gave up.

apps/server and apps/sync restart together.

**OAuth clients' grant types are kept and enforced.**
- **Storage and reading:** a registered client's grant types are stored. A metadata document's `grant_types` is read: grant types we don't offer are left out, and `authorization_code` must be there.
- **Defaults:** when `grant_types` is absent, the client gets both. RFC 7591 §2 would default to `authorization_code` alone; we deviate because such clients have had refresh tokens and MCP clients rely on them. Rows from before keep both: what those clients asked for wasn't stored, so one that registered with `authorization_code` alone keeps getting refresh tokens, as it has, until it registers again.
- **Fixed at approval:** whether a client may refresh is fixed when the person approves (`oauth_code.refresh`, `api_token.refreshable`).
- **A client without `refresh_token`:**
  - gets no refresh token (RFC 6749 §5.1 makes it optional);
  - is refused a refresh with `unauthorized_client`;
  - has a connection that ends with its access token, an hour later, so it stops counting toward the 25 a person may have.
  - The consent screen says it's for an hour instead of offering a length.

## Consequences

- **What each holder can sign:**
  - reading PowerSync's settings gives a key for row tokens only;
  - apps/sync still holds `TOKEN_SECRET`, so it can sign page-body and link tokens, which only it verifies (apps/server verifies link tokens for attachments too).
  - Asymmetric keys, which would let verifiers hold no signing key, aren't needed while the signer and these verifiers are run together.
- **Operations:** one more secret. A deploy is a reconnect for open pages and links.
- **Hourly connections** stay listed under tokens and connected apps, as expired, until pruned 90 days later, as any expired token does. An app that can't refresh and is approved again every hour adds a row each time.
- **A PowerSync upgrade** that changes how PowerSync reads its key would show in the PowerSync tests (`apps/server/src/powersync.test.ts`): a token signed with `TOKEN_SECRET` must be refused and one signed with PowerSync's own accepted.
