# 0085: Signing in to the MCP server with OAuth

- Status: accepted
- Date: 2026-12-14
- Plan: [M6](../design/m6-ai-mcp.md), PR 4 ("OAuth for MCP, then acceptance"), "The MCP server" (signing in, phase 2); question 14
- Builds on: [0083](0083-api-tokens.md) (tokens, levels, limits), [0084](0084-mcp-server.md) (`/mcp`), [0074](0074-link-previews.md) (fetching an address safely)
- Spec: MCP 2026-07-28, "Authorization" and its pages on discovery, client registration and security

## Context

PR 3 let any tool that can send a header use `/mcp` with a token a member pastes in. Some clients can't take a header and sign in only with OAuth: Claude's connectors and ChatGPT among them. On Claude's Team and Enterprise plans, OAuth is also how the server learns who is asking. The plan makes the app its own authorization server, approved on a consent screen in the app, issuing the same levels as a token. It cut OAuth first if M6 ran late; it didn't. PR 4 is opened as two: 4a OAuth (this record), 4b the acceptance pass.

The 2026-07-28 revision asks a server for:
- protected resource metadata (RFC 9728), found from the 401's `resource_metadata` or at the well-known addresses;
- authorization server metadata (RFC 8414 or OpenID discovery);
- the authorization code flow with PKCE S256;
- the `resource` parameter (RFC 8707), and tokens refused unless issued for this server;
- `iss` on the redirect (RFC 9207);
- refresh tokens rotated for public clients;
- client registration by Client ID Metadata Documents first (a draft, which clients and servers SHOULD support), pre-registration, or Dynamic Client Registration (RFC 7591), deprecated in this revision but allowed for at least twelve months.

## Decision

**No new dependency.** Better Auth 1.7.29 (pinned) has no OAuth provider plugin in its package. The pieces are small (two metadata documents, an authorize check, a token endpoint, a registration endpoint), and a library would bring its own storage of grants beside 3a's tokens. Everything below is ours, on Fastify, Postgres and Node's crypto.

**A connection is a token.** Redeeming an approval's code makes an `app.api_token` row, as making a token does, with the client's id and name: the person, the workspace, the level and an expiry chosen on the consent screen. It has no secret of its own. Approving makes nothing but the code: the choices wait in the code's row. So a consent link someone else crafted, approved and never redeemed leaves nothing behind, and nothing existing is touched. A person may connect the same client more than once (two accounts of one app, say), each a connection of its own; they revoke what they don't want. So everything 3a built applies as is:
- the Tokens screen lists it (as "Connected app");
- the person, or an owner or admin, revokes it there;
- a person who leaves or becomes a guest loses it (0033's trigger);
- MCP's switch stops it;
- the rate limits count it;
- history and the activity list name it by the client's name, marked "(connected app)", so it can't pass for a person or a token someone named;
- it counts toward a person's 25 tokens. Approve says so on the screen when they have 25 already. Redeeming checks again, with the membership row locked as `makeToken` does, and answers `invalid_grant` if the person has reached 25 since.

The client's name is taken through the tokens' `nameOf` (no invisible or direction characters, at most 100), and fixed on the connection when it is made: a document that changes later doesn't rename it. Nothing a client sends besides its name and redirect is shown, linked or fetched (`client_uri`, `logo_uri` and the rest are ignored).

**Access and refresh tokens** belong to a connection. An access token is `fwo_` and 32 random bytes, good for an hour. A refresh token is `fwr_` and 32 random bytes, good for 30 days and never past the connection's expiry. *Since M7 PR 6f a client that didn't name `refresh_token` among its grant types gets none, and its connection lasts its one access token ([decision 0096](0096-token-keys-and-grant-types.md)).* Each refresh gives a new pair, and the old refresh token stops. Redeeming a code or a refresh token locks its row (`SELECT … FOR UPDATE`) for the whole transaction, so two redemptions of one code can't both succeed by racing. A refresh token used again within 30 seconds of its rotation (a client retrying after a lost reply) gets another new pair, and the pair the first try made is stopped and marked as replaced, so only one pair is ever live; if that first pair has been used already, the retry ends the connection instead. Used again later, a rotated refresh token ends the whole connection: someone has a copy (RFC 9700 §4.14.2). Redeeming and refreshing check the connection, the person's membership and role, and MCP's switch, as `/mcp` does. Only SHA-256 hashes are stored. `/mcp` takes an access token as it takes a token (decision 0083); `bearerOf` accepts `fw_` and `fwo_`, never a code or a refresh token. Every request checks:
- the access token's own hour;
- the connection (revoked, expired);
- the person's membership and role;
- MCP's switch.

**Metadata.**
- `GET /.well-known/oauth-protected-resource/mcp`, and the same at `/.well-known/oauth-protected-resource`, say (the root form, strictly, should name the origin as the resource, RFC 9728 §3.3; this server has one resource, and clients that fall back to the root take it as it is, the MCP SDK's prefix check included):
  - `resource`: `${PUBLIC_URL}/mcp`
  - `authorization_servers`: [`PUBLIC_URL`]
  - `scopes_supported`: `read`, `write`, `trash`
  - `bearer_methods_supported`: `header`
- `GET /.well-known/oauth-authorization-server` says:
  - `issuer`: `PUBLIC_URL`
  - `authorization_endpoint`: `${PUBLIC_URL}/oauth/authorize`
  - `token_endpoint`: `${PUBLIC_URL}/api/oauth/token`
  - `registration_endpoint`: `${PUBLIC_URL}/api/oauth/register`
  - `response_types_supported`: `code`
  - `grant_types_supported`: `authorization_code`, `refresh_token`
  - `code_challenge_methods_supported`: `S256`
  - `token_endpoint_auth_methods_supported`: `none`
  - `client_id_metadata_document_supported`: true
  - `authorization_response_iss_parameter_supported`: true
  - `scopes_supported`
- There is no `/.well-known/openid-configuration`: we aren't an OpenID provider, and the spec asks for one of the two documents.
- The 401 from `/mcp` carries `resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"` and `scope="read write"`, so a client asks for read and write unless it chooses otherwise. Without a token it has no `error` (RFC 6750 §3.1); with one that isn't valid, `error="invalid_token"`.
- `PUBLIC_URL` is used without a trailing slash, and `issuer` and every `iss` are that string exactly.
- The metadata documents, the token endpoint and registration answer `Access-Control-Allow-Origin: *` without credentials, so a browser-based client (an inspector) can use them. They read no cookie. `/mcp` itself still refuses other sites (decision 0084).

**Scopes are levels.** `trash` includes `write`, which includes `read`. A client asks for some of them. Scopes we don't know (`offline_access`, `openid`, a client's own) are ignored rather than refused; none of ours, or no scope, means read and write. The consent screen offers levels up to the highest asked, starting at "read and write" where that was asked. The token answer's `scope` lists what was granted (`read write` for read and write). A tool beyond the level isn't on the connection's list (decision 0084), so there is no step-up: a person who wants more approves again.

**Clients.**
- **Client ID Metadata Documents.** A `client_id` is one when it is an `https` URL on port 443, with a path, and no fragment, user info, or `.` or `..` segments. It is fetched by `fetchJson`, beside link previews' `fetchTitle` (decision 0074) and sharing its checks:
  - the address is checked;
  - the name is looked up once, by a resolver of our own;
  - it connects only to public addresses;
  - **no redirect is followed**, since an open redirect on a client's own site would otherwise serve someone else's document under its name;
  - a 5 s clock;
  - only `application/json` or a `+json` type, at most 64 KiB;
  - never our own site, so no document can read as "details came from" us;
  - at most 20 fetches at once and 600 a minute across everyone: past either, the request is untrusted for now and nothing is kept, so the check page can't be used to make the server fetch without end.

  The document must be JSON, with `client_id` equal to the URL exactly, a `client_name`, and `redirect_uris`. Its `token_endpoint_auth_method` must be absent or `none`: `private_key_jwt` isn't supported. *Since M7 PR 6f its `grant_types`, if present, must include `authorization_code`; types we don't offer are left out, and without `refresh_token` it gets no refresh token ([decision 0096](0096-token-keys-and-grant-types.md)).* A good document is kept in memory for its `Cache-Control` max-age, at least 5 minutes and at most a day. A failed fetch is kept for a minute. The cache holds at most 1,000 documents, dropping the least recently used, and one URL is fetched once at a time, whoever asks. Every failure answers the same "this app's details couldn't be read", so the fetch tells a visitor nothing about the address.
- **Dynamic registration.** `POST /api/oauth/register` takes `redirect_uris` and `client_name`. It also takes `grant_types` (within `authorization_code` and `refresh_token`; stored and enforced since M7 PR 6f, [decision 0096](0096-token-keys-and-grant-types.md)), `response_types` (`code`), `token_endpoint_auth_method` (`none`), `application_type` and `scope`, and ignores anything else. It stores a client `cli_…` with no secret, and answers with the metadata it kept and `client_id_issued_at` (RFC 7591 §3.2.1). Registration is open, as the spec expects, so it is limited:
  - 20 a minute from one address (`X-Real-IP`, set by Caddy; an IPv6 address counts by its /64, and an IPv4 address written as IPv6 as itself) and 2,000 a minute in all, a ceiling against floods rather than a share anyone can use up. Someone with many addresses can hold the ceiling and keep clients that only register dynamically out for as long as they do; clients with a metadata document are unaffected. The count and the insert aren't locked together, so a burst from one address can pass 20 by a few;
  - a client a day old that no token row and no waiting code names is deleted: one never connected, or whose connections stopped and were swept (90 days after they stopped, as tokens are). A connection always outlives its client's row.
- **Redirect URIs** must be `https`, or `http` to a loopback host (`127.0.0.1`, `[::1]`, `localhost`), as the spec requires: app schemes (`cursor://`) aren't taken. They are compared exactly, except that the port of a loopback IP literal may differ (RFC 8252 §7.3), since a command-line client listens on whatever port is free; `localhost` must match its port too (RFC 8252 §8.3). No fragments, no user info, at most 10 of 2,000 characters each.

**The flow.**
1. The client opens `${PUBLIC_URL}/oauth/authorize?…` in the person's browser. It's a page of the app: Caddy and Vite serve the app there.
2. The page sends the query to `POST /api/oauth/authorize/check`. Like every changing route it needs the app's own Origin, and it is limited to 30 a minute from one address. It checks, in order:
   - `client_id`, fetching or finding the client;
   - `redirect_uri` against it (it may be left out when the client registered exactly one);
   - `state`, optional, at most 500 characters (a longer one isn't sent back);
   - `response_type=code`;
   - `code_challenge`, exactly 43 base64url characters, with `code_challenge_method=S256`;
   - `resource`, absent or `${PUBLIC_URL}/mcp`, with or without a trailing slash;
   - `scope`, text if present.

   **The page never redirects without a click.** If the client or its redirect doesn't check out, it says so and offers nothing. Any other failure shows what's wrong and a "Back to <host>" link carrying `error` (`invalid_request`, `unsupported_response_type`, `invalid_target`, `invalid_scope`), `state` and `iss`. A self-registered client's redirect is anyone's choice, so a redirect made without a click would be an open redirect through our address (RFC 9700 §4.11.2).
3. Someone signed out signs in on the page itself, with the email code, and the page carries on. For Google sign-in, which leaves the page, the query is kept in the tab's `sessionStorage` and the return address is this page's own path, `?resume`; when Google sign-in fails it comes back with `&error=…` as well, and the page shows why beside the sign-in form, with the request still kept.
4. The consent screen shows:
   - who is signed in (their email address), so someone who was signed in to an account not their own can tell;
   - the client's name, as "says it is", with the document's host in the heading for a metadata client ("Connect “X” from host?"), since the name is the client's own word and the host is what can be checked;
   - where it came from: the `client_id`'s host for a metadata document, or "registered itself, not verified" for a dynamic client. A metadata client counts as verified only when its redirect goes to the document's own host;
   - where approval sends the person: the redirect's host, and for a loopback one, "an app on this computer". With a loopback redirect the name is shown as unverified even for a metadata document, since any program on the computer can borrow a known client's id (MCP's security considerations);
   - a choice of workspace: those where the person may make tokens and MCP is on;
   - the level;
   - an expiry (7, 30, 90 or 365 days, starting at 90).

   Guests have no tokens, so no connections (question 13). A person with no workspace that qualifies is told why.
5. **Approve** sends the same query and the choices to `POST /api/oauth/authorize/approve`. It needs the session cookie and the app's own Origin, like every changing route. It checks everything again, including that the person may make tokens in that workspace and MCP is on there. It makes a code and answers with the redirect address carrying `code`, `state` and `iss`. **Deny** answers with `error=access_denied`. The page then goes there: the person clicked.
6. The code is `fwc_` and 32 random bytes, good for 60 seconds, and works once. It is bound to the client, the redirect URI (and whether the request named it), the PKCE challenge, the person, and the choices. (There is one resource, so nothing more to bind.) A code used twice ends the connection it made (RFC 6749 §4.1.2).
7. `POST /api/oauth/token` checks that `client_id` matches the code, and `redirect_uri` too, which may be left out only if the authorization request left it out (otherwise `invalid_grant`), that `code_verifier` has 43 to 128 unreserved characters and hashes (S256) to the challenge, and that `resource`, if sent, is ours. Only this route parses form-encoded bodies, and it takes nothing else (a JSON body is `invalid_request`): the parser is registered in its own Fastify scope, so every other route still takes JSON only, which the app's cross-site protection relies on. The token and registration routes take no Origin and read no cookie, since clients call them from servers. It answers `{access_token, token_type: "Bearer", expires_in: 3600, refresh_token, scope}`, `no-store`. Errors are RFC 6749's: `invalid_grant`, `invalid_client`, `invalid_request`, `unsupported_grant_type`, `invalid_target`. Codes and refresh tokens are compared by hash, so there's nothing to time.

**Framing and CSRF.** The consent page is the app's, so no other site may frame it. The site sends `X-Frame-Options: DENY`, and its CSP gains `frame-ancestors 'none'` in this PR, which it lacked: only `/s/` and `/check/` had it. Approval is a POST that needs the cookie (`SameSite=Lax`) and the app's own Origin. The page never approves without a click.

**Routes.** Caddy and Vite send `/.well-known/oauth-protected-resource*` and `/.well-known/oauth-authorization-server` to the API. `/oauth/authorize` stays the app's page, and `/api/oauth/*` goes with `/api/*`.

**Migration 0034:**
- `api_token` gets `client_id` (the metadata document's URL, or a registered client's id, which refers to `oauth_client`) and `client_kind` (`metadata` or `registered`), and `hash` and `prefix` may be null for a connection (a check keeps them null exactly then, and gives every connection an expiry; it's wrapped in `COALESCE(…, false)`, since a check that comes out null passes). The Tokens screen and its API show a connection as a connected app, with no prefix;
- `app.oauth_client` holds registered clients;
- `app.oauth_code` holds codes and the choices they carry;
- `app.oauth_grant_token` holds a connection's access and refresh tokens as hashes (since M7 PR 6f a connection whose client can't refresh has no refresh token: `refresh_hash` is null and the row ends with its access token, [decision 0096](0096-token-keys-and-grant-types.md)); a rotated row keeps `rotated_at` and `replaced`, the row that took its place, so a reuse is recognised.

**Tested** in `apps/server/src/oauth/route.test.ts` with the MCP SDK's own client (`auth()` and an `OAuthClientProvider`) doing discovery, registration or a metadata document, PKCE, the RFC 9207 issuer check and the exchange, then calling `/mcp`; in `packages/db/src/oauth.test.ts` for the migration's checks and cascades; and end to end in `apps/web/e2e/oauth.spec.ts` (consent, refusal, signing in on the page) and through Caddy in `mcp.spec.ts`.

None of these is in the PowerSync publication. Old codes and tokens are swept with the tokens, and deleting a connection deletes its codes and tokens.

## Consequences

- Claude's connectors, ChatGPT and any client that speaks the 2026-07-28 or 2025-11-25 authorization can connect without anyone copying a token.
- Owners and admins see and revoke connections where they see tokens. MCP's switch and a member's departure stop them at once.
- The server fetches addresses that clients name. It does so with the same protections as link previews, and only for a `client_id` someone opened the authorize page with.
- Dynamic registration lets anyone add rows; the limits and sweeps bound them. It can be turned off when clients stop needing it.

## Alternatives considered

- **Better Auth's OAuth provider** (a separate package in newer releases) or another library: a second store of grants, and a dependency to review and pin, for little code.
- **Access tokens as signed JWTs** (`packages/tokens` already signs HS256): no lookup, but no instant revocation, and `/mcp` looks up the connection on every call anyway.
- **Only Client ID Metadata Documents.** Fewer rows from strangers, but clients that only do dynamic registration couldn't connect for another year.
- **An OpenID configuration document** as well: it would claim an OpenID provider we aren't.
- **Scopes beyond the three levels** (per tool, per page): the levels are what tokens and the activity list already speak.
