# 0018: M2's dependencies and providers

- Status: accepted
- Date: 2026-12-06
- Evidence: [docs/design/m2-sync.md](../design/m2-sync.md), [docs/research/m2-open-questions.md](../research/m2-open-questions.md), [spike log section 8](../spikes/spike-b-row-sync.md); decisions [0006](0006-row-sync-powersync.md) and [0017](0017-powersync-web-client.md)

## Context

The M2 plan (PR 3) records the dependencies and outside services M2 adds, other than `@powersync/web` ([0017](0017-powersync-web-client.md)). They are:

- Better Auth for accounts;
- the PowerSync service image;
- a property-testing library for `packages/access`;
- a mail provider for sign-in codes and invites.

Each package is added in the pull request that first uses it.

The rules that apply (CLAUDE.md):
- licenses on the allowlist, transitive ones included;
- permission checks on the server only.

Sign-in is by Google or a code sent by email. There are no passwords, and accounts are created only by redeeming an invite (the plan, "Accounts and tokens").

Versions and licenses were checked with `npm view` and Docker Hub on 2026-12-06. Better Auth and fast-check were also installed on their own, with install scripts off, to list every package they bring in.

## Better Auth

| Package (version) | License | Brings in |
| --- | --- | --- |
| `better-auth` 1.7.29 | MIT | Core, telemetry, utils and its adapters (Kysely, Drizzle, Prisma, Mongo, memory); `better-call`, `@better-fetch/fetch`, `jose`, `kysely`, `zod`, `nanostores`, `defu`, `@noble/hashes`, `@noble/ciphers`. All MIT. The adapters' drivers are optional peers and aren't installed. No install scripts |

**Its security record.** It published 40 advisories in 2026, one of them a duplicate (repository advisories, [github.com/better-auth/better-auth/security/advisories](https://github.com/better-auth/better-auth/security/advisories), read 2026-12-06). 13 were fixed in 1.7.16, and 12 of those were published together on 2026-11-03. Most were in plugins this record doesn't use: organization, admin, SSO, SCIM, OAuth provider, OIDC, device authorization, Stripe, Expo, Electron, phone number and passkey. These were in what we use:

| Advisory | What | Fixed in |
| --- | --- | --- |
| GHSA-2f9c-7xj7-gh55 | The email-code attempt limit could be raced | 1.7.16 |
| GHSA-fvxx-76fc-893x | Revoked sessions stayed valid with the cookie cache | 1.7.16 |
| GHSA-9hm7-xhfp-cx58 | An OAuth provider's unverified email was treated as verified | 1.7.16 |
| GHSA-qq9h-g4jm-xgf3 | An attacker's password survived a later email-code sign-in | 1.6.22 |
| GHSA-g38m-r43w-p2q7 | OAuth sign-in linked to an account an attacker registered first | 1.6.11 |
| GHSA-p6v2-xcpg-h6xw | The rate limiter was bypassed by rotating IPv6 addresses | 1.4.17 |

1.7.29 is outside every affected range, and no advisory is unfixed. Only one newer build exists, the pre-release 1.8.0-beta.12, which isn't used.

**The public databases lag.** OSV and GitHub's global advisory database didn't list the November batch a month after it was published. They returned nothing for 1.7.15, which is affected. So `pnpm audit` would miss them, and the repository's own advisory page is the feed to watch.

**Configuration**, from reading 1.7.29's source. Where we change a default, the default is given:

- **Email codes** (`emailOTP` plugin):
  - **8 digits** (default 6), 5-minute expiry, 3 attempts. Attempts are counted atomically per address since 1.7.16. *Changed in M7 PR 6e ([decision 0095](0095-sign-in-codes.md)): 30 attempts per code, with wrong codes counted per address and client, and a code sent again works at most 10 minutes from when it was made.*
  - Codes are stored **hashed** (`storeOTP: "hashed"`; the default is plain text). *Changed in M7 PR 6e* ([decision 0095](0095-sign-in-codes.md)): stored encrypted, sent again while live rather than replaced, 30 tries per code, and requests and wrong codes counted per address and client.
  - Why 8 digits: sends are limited to 5 an hour per address, so an attacker gets about 131,000 guesses a year at one address. Against 6 digits that is about a 12% chance of success; against 8 it is about 0.13%. *Changed in M7 PR 6e ([decision 0095](0095-sign-in-codes.md)): 30 wrong codes an hour per address, about 263,000 a year, about 0.26% against 8 digits.*
- **Sign-up only through an invite:**
  - A `databaseHooks.user.create.before` hook refuses to create any user without a valid pending invite redemption, which is bound to a short-lived cookie (the plan).
  - `disableImplicitSignUp` is not enough, because a client can override it with `requestSignUp: true`.
  - PR 5 confirms in the source that both email-code and Google sign-up go through the hook. If either doesn't, sign-up is turned off for both and the invite route creates the user itself.
- **Requests for a code never reveal whether an address has an account.** With sign-up off, the plugin answers success for an unknown address and sends nothing. That matches the plan.
- **Rate limits:**
  - On in every environment (`enabled: true`; the default is production only), and kept in Postgres (`storage: "database"`; the default is memory).
  - Built in: code sends limited to 3 per 60 s per IP. Code sign-ins are 3 per 60 s too: the email-code plugin's own rule for its route replaces the core 3 per 10 s rule for `/sign-in*` (corrected in M7 PR 6e).
  - Better Auth's limits count per IP, not per address. A `before` hook on the send route adds the plan's per-address limit, kept in the same table.
- **Client IP.** By default it is read from `X-Forwarded-For`, which a client can forge. Caddy and Coolify set a header of their own from the connection's address, and Better Auth reads only that one (`advanced.ipAddress.ipAddressHeaders`). IPv6 addresses are limited per /64.
- **Sessions:**
  - The cookie cache stays off, as it is by default, and the configuration says so explicitly.
  - Cookies: `SameSite=Lax`, `HttpOnly`, and `Secure` with the `__Secure-` prefix over HTTPS.
  - ~~7-day sessions, refreshed daily.~~ *Corrected in M7 PR 6:* 7-day sessions, never refreshed. Nothing in the app refreshed them (the web app never calls `get-session`, and our routes read the session with `disableRefresh`), but Better Auth's `get-session`, which the API forwards, would have, so refresh is now turned off (`disableSessionRefresh`). Every session ends 7 days after sign-in, however active it is. That is the absolute limit; there is no shorter idle limit ([security review](../security-review.md#signing-in-and-sessions)). *M7 PR 6b:* `get-session` is no longer forwarded at all, signing in ends the session the browser had, and people can list and end their sessions ([design](../design/m7-6b-sessions.md)).
  - `trustedOrigins` is the configured public origin only. Better Auth rejects cookie-carrying requests whose `Origin` or `Referer` isn't trusted. PR 5 checks this against `apps/server`'s JSON-only rule.
- **Google:**
  - Account linking stays on its defaults: both sides must have verified email (`requireLocalEmailVerified`), and `trustedProviders` is empty.
  - The plan's rule against linking unverified accounts is the default, and a test pins it.
- **Database:**
  - Better Auth uses our `pg` pool through its built-in Kysely adapter.
  - Its tables live in an `auth` schema via `search_path`, with names set by `modelName`.
  - Its SQL is generated once with `auth generate` and committed as our migration.
  - Runtime schema validation is off (`advanced.database.validateSchema: false`), and CI runs its schema check instead.
- **Telemetry** is off by default (`@better-auth/telemetry` sends only if an option or `BETTER_AUTH_TELEMETRY` turns it on). The configuration sets `telemetry: { enabled: false }` so a later default can't change that.
- **Plugins not used:**
  - organization, which conflicts with shareable invites and has had most of the advisories;
  - admin;
  - magic link: corporate mail scanners use up single-use links;
  - two-factor, passkey, SSO, SCIM, OAuth proxy, OAuth/OIDC provider, phone number, API keys, Stripe, Expo, Electron.

**Upgrades.** Pinned exactly in `apps/server`. The repository's advisory list is checked weekly by a scheduled CI job (`gh api repos/better-auth/better-auth/security-advisories`), which fails when an advisory covers the pinned version. The repo has no Renovate or Dependabot, so this job, added with PR 5, is what notices. A patch release is taken after reading its advisories and running the auth tests. A minor release, such as 1.8, gets its own pull request.

## The PowerSync service

`journeyapps/powersync-service:1.29.1` (Apache-2.0 since 1.28, decision 0006), pinned by digest in `deploy/staging` and `deploy/coolify`:

- index `sha256:4c6c2c4312e7339206dfbc5cc385ae2a6e29e2908fa0b2a2d669f07f3c959635`;
- amd64 `sha256:edb36b192fc773805bd1314630e0d2d129a037e13dc22c004c641603e68f8354`.

It is the newest stable release. 1.30 and 1.31 are only `-dev` and `-next` builds so far. It is the version spike B and M2's PRs 1 and 2 were measured on. An upgrade reruns `spikes/row-sync`'s tests, the browser bench (decision 0017) and the fan-out bench before it is deployed. Its 1,000-bucket and 1,000-parameter-result limits are rechecked then, since a release could change them.

## Property testing

| Package (version) | License | Brings in |
| --- | --- | --- |
| `fast-check` 4.11.0 | MIT | `pure-rand` 8 (MIT) |

It runs inside Vitest with plain `fc.assert`. `@fast-check/vitest` isn't needed, and its current releases require Vitest 4, while the repo uses Vitest 3. It is a development dependency of `packages/access` (PR 4), used for the sequential property test and for generating the concurrent pairs in PR 8.

## Mail provider

Mail is sent through the provider's HTTP API with `fetch`, behind a small `send({ to, template, data })` transport in `apps/server`, so no SDK. In development and tests, an adapter writes messages to a file or keeps them for the test. Both providers were compared on 2026-12-06 from their own pages, unless marked otherwise.

| | Postmark | Resend |
| --- | --- | --- |
| Free tier | 100 a month | 3,000 a month, at most 100 a day |
| Our beta, about 3,000 a month | Basic $15/month (10,000 included). With 7-day retention: Pro plus the retention add-on, about $21.50 | Free, but an invite burst could hit the daily cap; Pro $20 |
| About 50,000 a month | $55–66 | $20 |
| Transactional mail kept apart | Separate streams; broadcast mail on separate infrastructure | Advice to use separate subdomains |
| Message bodies kept | 45 days; 7–365 with the retention add-on | 30 days; shorter only on Enterprise |
| Data location | US; no EU plans stated | US; an EU region changes only where mail is sent from |
| Audit report | Postmark's own SOC 2 status couldn't be confirmed | SOC 2 Type II |
| Send-only API keys | No (per-server tokens) | Yes, optionally per domain |
| Idempotency key | No | Yes, 24 hours |
| Signed webhooks | No (basic auth or an IP allowlist) | Yes |
| Open and click tracking | Off by default | Off by default |
| Delivery record | Publishes time to inbox. Third-party monitors report sending delays of 4–17 hours on three days in 2026 | Third-party monitors report a delay of about 26 hours to Microsoft-hosted domains around July 2026, and several API or region outages |

Sources: [Postmark pricing](https://postmarkapp.com/pricing), [message streams](https://postmarkapp.com/support/article/1207-how-to-create-and-send-through-message-streams), [EU privacy](https://postmarkapp.com/eu-privacy), [email API](https://postmarkapp.com/developer/api/email-api), [webhooks](https://postmarkapp.com/developer/webhooks/webhooks-overview); [Resend pricing](https://resend.com/pricing), [regions](https://resend.com/docs/dashboard/domains/regions), [GDPR](https://resend.com/security/gdpr), [security](https://resend.com/security), [send email](https://resend.com/docs/api-reference/emails/send-email), [API keys](https://resend.com/docs/api-reference/api-keys/create-api-key). The third-party incident reports (IsDown, Pingoru) weren't checked against either status page. No independent head-to-head delivery test was found.

**Decision: Postmark.** Sign-in codes are the only way in for anyone not using Google. So the deciding factor is whether a code arrives quickly in a Microsoft 365 or Google Workspace inbox. Postmark sends only transactional mail on its transactional infrastructure, and it has the longer record at that. Its retention can be cut to 7 days. The price difference is small at our volume.

Postmark's gaps, and how we handle them:

- **No idempotency key.** Mail is sent from the jobs table the plan already has (side effects as jobs, keyed by `opId`), and a job is marked sent before the call returns. A crash in between can drop a message rather than send it twice. For a sign-in code that is the right way round: the person asks again.
- **Unsigned webhooks.** M2 doesn't use webhooks. Bounces are read from its API when they're needed (M5's notifier).
- **US storage, and message bodies kept for 7 days.** Postmark goes on the privacy page's list of processors. Codes expire in 5 minutes and are single-use, so a stored copy is useless soon after it arrives.
- **Per-server tokens, not send-only keys.** The token lives only in `apps/server`'s secrets, with one Postmark server for staging and one for production.

**Domain setup:**
- a sending subdomain with SPF, DKIM and a custom Return-Path (Postmark's `pm-bounces` CNAME), so SPF and DKIM both align for DMARC;
- DMARC at `p=none` with reports at first, raised to `quarantine` once reports are clean;
- tracking stays off, so mail scanners never meet rewritten links.

**What would make us switch to Resend:**
- a design partner requires a vendor's SOC 2 Type II report;
- volume makes the price difference matter, at about 50,000 a month or more;
- we need send-only keys, signed webhooks or a native idempotency key.

The transport interface is small enough that switching is a new adapter, not a migration. If a partner requires mail data to stay in the EU, neither provider qualifies.

## Consequences

- PR 5 adds Better Auth with the configuration above and tests that pin each choice that departs from a default:
  - codes are hashed and 8 digits long (encrypted since M7 PR 6e, [decision 0095](0095-sign-in-codes.md));
  - rate limits are kept in Postgres;
  - only the proxy's header is read as the client IP;
  - no user is created without an invite;
  - the cookie cache is off;
  - telemetry is off.
- PR 4 adds `fast-check` to `packages/access`.
- PR 7 sets up Postmark on staging (the domain records and a staging server token) and checks delivery to a Microsoft 365 and a Gmail inbox by hand.
- PR 9 pins the PowerSync image by digest.
- PR 5 adds the weekly advisory check to CI.
- Revisit Better Auth if an advisory lands in a plugin we use and a fix is slow, or if 1.8 changes a default we rely on. Revisit Postmark under the conditions above.

## Addendum: PR 5's read-through (2026-12-07)

PR 5 read Better Auth 1.7.29's published source before wiring it in (the plan's step 5). The record above holds. Eight findings changed the configuration or added code:

| Finding | Where in 1.7.29 | What we do |
| --- | --- | --- |
| A `user.create.before` hook that returns `false` makes email-code sign-up fail with a 500, after the code is used up | `plugins/email-otp/routes.mjs`, `createSession(newUser.id)` on a null user | The hook throws a 403 instead. Both sign-up routes, email code and the Google callback, go through it, so the plan's fallback (sign-up off, the invite route creates users) isn't needed |
| The password routes stay live with passwords off: the code plugin can reset a password and so create a password account | `email-otp/reset-password`, `utils/password.mjs` | `apps/server` forwards only four routes to Better Auth (send a code, sign in with it, get the session, sign out); every other path under `/api/auth` is a 404. The mail callback sends `sign-in` codes only |
| The origin check is skipped when it detects a test runner | `context/create-context.mjs`, `skipOriginCheck` | `advanced.disableOriginCheck: false` is set explicitly, so the tests run the check and can fail |
| A request without a usable client address shares one rate-limit bucket with every other such request; a header holding several addresses is ignored | `api/rate-limiter/index.mjs`, `no-trusted-ip` | Production refuses an auth request without the proxy's header, and every environment refuses a malformed one. Caddy always sets `X-Real-IP` from `{client_ip}`, trusting only proxies on private ranges, read from the right |
| `BETTER_AUTH_SECRET(S)`, `BETTER_AUTH_TRUSTED_ORIGINS`, `BETTER_AUTH_TELEMETRY` and `BETTER_AUTH_URL` override or add to the configuration, and a built-in secret is used outside production | `context/helpers.mjs`, `create-context.mjs` | The server refuses to start while any `BETTER_AUTH_*` variable is set, and passes its own secret (`AUTH_SECRET`, at least 32 characters in production) |
| Three routes accept form-encoded bodies, and unknown fields are dropped rather than refused; the code sign-in takes a client-chosen name and picture | `api/routes/sign-in.mjs`, `email-otp/routes.mjs` | Fastify parses only JSON before forwarding, each forwarded route has a schema that refuses unknown fields, and the hook replaces the name and picture: the name others see is chosen when the invite is redeemed (`app.profile`) |
| Pending codes are stored under the plain address | `verification.storeIdentifier`, default `plain` | `storeIdentifier: "hashed"` |
| The CLI check named in the plan has a programmatic form | `getMigrations` in `better-auth/db/migration` | A test asserts it would create, add and index nothing against our migrations, in place of a CLI step in CI. The tables were generated with its `compileMigrations` and committed as migration 0004 |

Also confirmed:
- Its dependencies are all MIT.
- Telemetry sends nothing in this version; its only outside calls are to Google.
- Account linking needs verified email on both sides, and Google's `email_verified` is honored.
- `getSession` costs two queries per request with the cookie cache off; our own routes call it without refreshing the session, and since M7 PR 6 Better Auth's `get-session` doesn't either (`disableSessionRefresh`).
- The session cookie is `better-auth.session_token`, `__Secure-` prefixed in production, HttpOnly, SameSite=Lax, 7 days.

**Changes to the plan's split.** PR 5 lands as two PRs. 5a is the server; M1's invite sign-in keeps running the web app until 5b's screens move it to accounts. The Postmark adapter moved from PR 7 into 5a, since it is a single `fetch` call and staging needs it once 5b lands. Until a token is set, `MAIL_TRANSPORT` is `off` in production, and code requests get the same 503 for every address. Guest invites are refused until PR 8: M1's page routes would show a guest every page.

**Per-address limit.** *Changed in M7 PR 6e ([decision 0095](0095-sign-in-codes.md)): counted per address and per client, with keyed hashes, 30 requests an hour per address and 5 per client.* It counts code requests, not sends, for every address alike: 5 an hour per SHA-256 of the lower-cased address, kept for an hour. A sixth request gets a 429 whether or not the address has an account, so the limit reveals nothing. Mail is sent without waiting for it, so the time to answer doesn't reveal it either.

## Addendum: PR 7, Google sign-in (2026-12-07)

PR 7 read Better Auth 1.7.29's social sign-in, its callback, its state handling and its Google provider before turning Google on. The record holds. What PR 7 found and does:

| Finding | Where in 1.7.29 | What we do |
| --- | --- | --- |
| The social sign-in route also signs in with an ID token posted by the client, and takes client-chosen return addresses, scopes and extra parameters | `api/routes/sign-in.mjs`, `socialSignInBodySchema` | The app sends only `{ provider: "google", next }`, with `next` one of two names. The server swaps in its own body: return addresses on the public origin, no ID token, no scopes, and `disableRedirect`, so the app follows Google's address itself |
| OAuth state is kept in the database, with a signed state cookie the callback must match, and is used once | `state.mjs`, `storeStateStrategy: "database"` | Nothing to add. A callback in another browser, or a replayed one, comes back with `state_mismatch` (tested) |
| A failed callback redirects to the sign-in's error address, or else to `/api/auth/error`, which the API doesn't forward | `api/routes/callback.mjs`, `onAPIError.errorURL` | Errors go back to the page that started, and `onAPIError.errorURL` is the app's root. The app reads `?error=` and says what happened |
| A refused sign-up only reaches the error address if the thrown error carries a code | `callback.mjs`, `e.body?.code` | The invite-only hook throws with the code `invite_required` |
| The code flow reads Google's ID token from the token endpoint's answer without verifying its signature | `@better-auth/core` `social-providers/google.mjs`, `getUserInfo` | Accepted: it comes straight from Google over TLS in exchange for a code and our client secret, with PKCE, which is what OpenID Connect allows for a confidential client |
| Google's access, refresh and ID tokens are stored on the account, and updated at each sign-in | `oauth2/link-account.mjs` | `account.create.before` and `account.update.before` hooks set them to null. Nothing calls Google after sign-in, so a database read can't act as anyone at Google |
| Linking copies the provider's name and picture onto the user only if `updateUserInfoOnLink` is set | `applyUpdateUserInfoOnLink` | It is stated as false, with the linking defaults (`requireLocalEmailVerified`, no trusted providers) pinned by a test. The name others see stays the one chosen when joining |

**The invite across the redirect.** The plan said to record the invite against a cookie bound to the OAuth `state`. The pending redemption is already held server-side against `fw_invite`: an httpOnly, SameSite=Lax cookie scoped to `/api`, set by the JSON-only `/api/invites/start`, which another site can't call. Google's redirect back is a top-level GET, so the cookie comes with it, and the user hook finds the redemption there. Binding it to the state as well would add nothing: Better Auth's own state cookie already ties the callback to the browser that started it. After the round trip, `GET /api/invites/pending` tells the app which invite it is finishing.

**Google client.** `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, both or neither. `prompt=select_account` lets someone with several Google accounts choose one each time. Setting up the client and Postmark's records on staging is in `deploy/sign-in.md`, and the plan checks Google there by hand. The tests run the whole flow against a fake Google token endpoint.
