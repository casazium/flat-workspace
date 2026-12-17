# Security review, M7 PR 6

The beta's security review ([M7 plan](design/m7-beta.md), "The security review"), done on 2026-12-17 against the code at this pull request. It has five parts:

- the scans that now run in CI, and why each allowed finding is allowed;
- the threat model: who might attack, and what stops them;
- the checks the plan asked for by name;
- OWASP ASVS 5.0, requirement by requirement, cross-checked against the OWASP Top 10:2025 and the API Security Top 10 2023;
- what the review found, what this PR fixed, and what is left for PRs 6b and later.

It is our own review, not an outside audit. The ASVS pass was done by five reviewers working independently from the code, each on a few chapters; their findings were then checked against the code before being written here. Requirements are cited by their ASVS 5.0 identifiers only. The standard's text is CC BY-SA and isn't copied here; read it at [the ASVS project](https://github.com/OWASP/ASVS/tree/v5.0.0).

[docs/security.md](security.md) is the page for workspace owners: who sees what and what removing access does. This page is for reviewers, and for us.

## Scope

- **Level 1 of every chapter**, and **Level 2** of the chapters where our risk sits: V5 (files), V7 (sessions), V8 (authorization), V9 (self-contained tokens) and V10 (OAuth). That is 117 requirements.
- **Everything we run:** apps/server, apps/sync, PowerSync's configuration and sync rules, the web app, the Caddy proxy, the backups, and the images in `deploy/`.
- **Not in scope:** Stripe, Google, Slack, Postmark and Anthropic themselves; the hosting provider; the people operating the server. Where we depend on one of them, the table says so.

## The scans

Each scan runs in CI ([ci.yml](../.github/workflows/ci.yml)) from its own pinned image; none is shipped or added to the lockfile ([decision 0094](decisions/0094-security-scans.md)). Each fails on any finding its allowlist doesn't name, and every allowlist entry says why it's there. Entries for vulnerabilities lapse on a date, after which CI fails again until the finding is fixed or looked at afresh.

| Scan | What it reads | When | Allowlist |
| --- | --- | --- | --- |
| gitleaks 8.30 | Every commit in the repository's history | Every pull request and the weekly run | [.gitleaksignore](../.gitleaksignore): 19 fingerprints, each a test value or the development secret, grouped under why |
| OSV-Scanner 2.3 | pnpm-lock.yaml: every package, tools included | Every pull request and the weekly run | [osv-scanner.toml](../osv-scanner.toml): 8 advisories in Vitest 3 and the test tools it brings, until 2027-03-17 |
| Trivy 0.68 | The five images we build (app, proxy, PowerSync, Postgres, backups), from fresh base images; high and critical findings that have a fix | The weekly run, and pull requests that change what goes into an image | [.trivyignore.yaml](../.trivyignore.yaml): 49 entries in 6 groups, below |
| ZAP 2.17 baseline | The staging stack built from the pull request, as a visitor who hasn't signed in sees it, through the proxy over HTTPS | Weekly, and by hand | [tools/zap/rules.tsv](../tools/zap/rules.tsv): 7 rules set to ignore, each with its reason |

How quickly we act on what the scans find (V15.1.1): a **critical** finding in something we ship, within **7 days**; a **high** one, within **30 days**; anything in tools that never ship, at the next upgrade of that tool and within 90 days. "Act" means upgrade, or add an allowlist entry that explains why the finding can't be reached or must wait, with a date no more than 90 days out. Better Auth's own advisories are still checked separately on every run ([decision 0018](decisions/0018-m2-dependencies-and-providers.md)), since the public databases lag them.

What the first runs found, and what was done:

- **gitleaks:** no real secret, in any commit. The 19 matches are Stripe and Slack test values in tests, made-up live-looking keys that tests check we refuse, idempotency keys in a web test, and the development secret as PowerSync's spike reads it.
- **OSV-Scanner:** `cross-spawn` below 7.1.1 (command injection on Windows), pulled in by build tools: now overridden to 7.1.x in [pnpm-workspace.yaml](../pnpm-workspace.yaml). Eight advisories in Vitest 3, tinypool, glob and minimatch, all in test tooling: allowed until Vitest 4, which is its own PR because it changes how every package's tests run.
- **Trivy, before:** several hundred findings. The images pinned Postgres 17.6 and Caddy 2.10 at patch level, so they never picked up fixes; the app image shipped the whole development install and npm; and no image upgraded its operating-system packages. **After:** Postgres follows 17's minor releases on Debian trixie and Caddy follows 2's; the app image holds only production dependencies, on a plain Node image with npm, npx and corepack removed; and every image upgrades its operating-system packages when built. What remains is allowed with reasons:

| Image | Finding | Why it's allowed | Until |
| --- | --- | --- | --- |
| proxy | Caddy's Go standard library, `x/net` and `klauspost/compress` | Fixed upstream, waiting on a Caddy release built with them; the image is rebuilt weekly from `caddy:2-alpine`, so the next release clears these | 2027-02-28 |
| Postgres | Go standard library in the official image's `gosu` | gosu runs once at start to drop root and reads no input; none of these can reach it | 2027-03-17 |
| app | tinypool 1.1 | Installed as a peer of Better Auth's test helpers, which the app never loads; goes with Vitest 4 | 2027-03-17 |
| PowerSync | MongoDB and SQL Server drivers | Our PowerSync reads and stores in Postgres only, so neither driver is loaded; still there in PowerSync 1.31.1, the newest | 2027-03-17 |
| PowerSync | ws 8.22, a denial of service through unanswered pongs | Still in PowerSync 1.31.1. Short date, so a fixed release is taken quickly ([tasks](tasks.md)) | 2027-01-31 |
| proxy, PowerSync, backups | Alpine's busybox and OpenSSL | Fixed upstream, not yet in the Alpine release these images are built on (each build runs `apk upgrade`) | 2027-01-31 |

- **ZAP:** no failure. It warned that the main site's policy didn't set `base-uri`, `form-action` and `object-src`, which don't fall back to `default-src`, and that no `Permissions-Policy` was sent. Both are fixed in this PR. It raises seven more, each set to ignore with its reason in the rules file: four are informational, two are low (timestamps in minified code, no Cross-Origin-Embedder-Policy) and one medium. One is the policy's `img-src https: http:`, which lets people's pages show images from other sites; ZAP ignores whole rules, so the rest of the policy is pinned by [caddy.test.ts](../apps/web/src/install/caddy.test.ts) instead.

## The threat model

What we protect, in order: what's in people's workspaces (pages, rows, files, comments); who can see and change it; their accounts and sign-ins; the workspace's billing; and our own secrets (`TOKEN_SECRET`, `AUTH_SECRET`, Stripe's and Slack's keys, the backup passphrase). For each attacker below: what they want, how they'd try, what stops them, and what's left.

### A member reaching another workspace

**Wants:** pages, rows or files of a workspace they don't belong to. **Tries:** another workspace's id in the `x-workspace-id` header, page or row ids from another workspace in API calls, sync connections and MCP tool calls, or a token made for one workspace used in another.

**What stops them:** every route takes the workspace from the header and checks a current membership, or loads the object and checks its workspace, on the server (V8.2.1, V8.4.1). Row writes go through per-table column lists that can't move a row between workspaces (V8.2.3). Sync connections are checked per page and per person ([decision 0018](decisions/0018-m2-dependencies-and-providers.md)); PowerSync's sync rules only send a member their own workspaces' rows. MCP and API tokens belong to one workspace. A page in another workspace answers exactly as a missing one does. The tests that would fail are listed against V8.2.2 and V8.4.1 below.

**Left:** nothing found. Two reviewers looked for a route or tool that loads by id without the check, and found none.

### A guest reaching past their pages

**Wants:** pages that weren't shared with them, other guests, or the member list's email addresses. **Tries:** page ids by guessing or from links, the sync service directly, PowerSync's streams, search, AI and MCP tools, comments and mentions.

**What stops them:** [packages/access](../packages/access) decides what a guest sees, the same way for the API, sync, search, AI and MCP; a guest's sync rules project only shared pages and never other guests. The e2e test `guest-isolation.spec.ts` acts as a hostile guest against the endpoints directly. Uploads are served with `default-src 'none'; sandbox` and nosniff; images inline by their detected type, everything else as a download, so a file can't run script on our origin (V5.2, V5.3).

**Left:** a guest with edit access can attach a file that is malicious to whoever opens it after downloading. Nothing scans uploads for malware (V5.4.3). That is PR 6c.

### A stolen token

**Wants:** to act as someone. **Has:** a copy of a session cookie, a sync or PowerSync token, an API token, or an OAuth access or refresh token.

**What limits them:**

- **Session cookie:** HttpOnly, Secure and SameSite=Lax, with the `__Secure-` prefix; it lasts 7 days from sign-in and, since this PR, is never extended (before it, asking Better Auth's `get-session` once a day kept a copied cookie alive indefinitely). Signing out deletes it on the server. Deleting an account needs a sign-in less than 10 minutes old.
- **Sync and PowerSync tokens:** 15 minutes, one audience each; since this PR they are also refused if signed for longer than an hour.
- **API tokens:** shown once, stored as hashes, one workspace, a level, an optional end date; revocable on the Tokens screen.
- **OAuth:** access tokens for an hour; refresh tokens rotate, and a copy used after the 30-second retry grace ends the connection. Codes last 60 seconds, need PKCE, and a code used twice ends the connection it made: since this PR, only when the second use carries the right app and verifier, so someone who saw a spent code can't end someone else's connection.

**Left:** before PR 6b, a stolen session cookie stayed valid for up to 7 days even if its owner signed in again (V7.2.4), people couldn't see or end their other sessions (V7.5.2), and sync tokens outlived sign-out by up to 15 minutes (V7.4.1). **PR 6b** fixed these: signing in ends the browser's old session, the account screen lists sessions and ends them, the operator has `admin sign-out`, and apps/sync closes an ended session's pages at once. PowerSync tokens still read rows for up to 15 minutes after sign-out. Within the 30-second grace a thief holding a refresh token can take a new pair first, which stops the legitimate app's; that app's next refresh, outside the grace, then ends the connection, so the theft is noticed but not prevented (V10.4.5).

### A hostile page an agent reads

**Wants:** to make AI or an MCP-connected agent act for the attacker. **Has:** text in a page, a row, an imported file or a link card the agent reads, written by someone in the workspace or pasted from outside.

**What stops them:** described in [security.md](security.md), "What AI can be tricked into": tools act with the person's own access and no more; MCP tokens carry a level (read, comment, write), and the person sets it; writes by an agent are marked as the agent's and can be undone from history; nothing an agent reads can widen its token's level or workspace; AI is sent only what the person could read.

**Left:** within what the person allowed, an agent can still be misled into changing what the person could change. That is inherent to giving an agent write access; it's why read is the default level and why every change is kept in history.

### A forged webhook

**Wants:** a paid plan without paying, or to change another workspace's billing. **Tries:** posting a made-up Stripe event to `/api/stripe/webhook`, or replaying a real one.

**What stops them:** the route reads the raw body (at most 1 MB) and checks Stripe's signature with the endpoint's secret and Stripe's replay tolerance before reading anything; an event id is handled once. The event itself is not trusted: it only names a customer, whose state is then fetched from Stripe's API with our key ([decision 0089](decisions/0089-stripe.md)). So even a correctly signed event can't say what plan a workspace has.

**Left:** nothing found.

### Someone with the server's disk or a backup

**Wants:** everything. **Has:** a copy of the database volume, the attachments volume, or the backup bucket.

**What it gives them:**

- **The server's disk:** everything on it, by design. Slack tokens and AI keys are encrypted with keys from the environment, not from the database (AES-256-GCM, bound to their row); sign-in codes, API tokens, OAuth tokens and invite secrets are stored as hashes. Our secrets are in the environment, not on the data volumes. Protecting the host is the operator's part.
- **The bucket:** nothing readable without the backup passphrase, which is kept apart from the bucket ([decision 0093](decisions/0093-backups.md)). restic encrypts with authenticated encryption. pgBackRest can only use AES-256-CBC, which isn't authenticated, so someone able to write to the bucket could alter a backup undetected by the encryption alone. Object Lock, in governance mode, keeps the bucket's copies from being changed or deleted with the server's own key for the retention period, which covers that; the restore drill checks the result. Decision 0093 notes that pgBackRest and restic are still to be checked against Object Lock on the real bucket before the drill.
- **Deleted workspaces:** a deleted workspace stays in backups until they age out, at most 35 days, as both delete screens say ([decision 0092](decisions/0092-deleting-workspaces-and-accounts.md)).

**Left:** pgBackRest's unauthenticated cipher (V11.3.2), accepted with Object Lock as the control, and recorded in decision 0093.

### And two more the plan didn't name

- **Someone keeping a person from signing in.** Asking for codes needs no proof. Before PR 6e each request replaced the address's code and 3 wrong guesses used a code up, so anyone who knew an address could stop codes working for it from one computer. **Since PR 6e** a live code is sent again rather than replaced, and requests and wrong codes are counted per address and client ([decision 0095](decisions/0095-sign-in-codes.md)): keeping someone from signing in by code for an hour takes five IPv4 addresses or IPv6 /48s. That is still within reach of someone determined; Google sign-in still works. Mails of a code already sent stay at 5 an hour per address.
- **Someone who can read PowerSync's settings.** PowerSync verifies its tokens with the same secret apps/server signs every token with, so whoever reads PowerSync's environment could mint tokens for the sync service too. PR 6f gives each audience its own secret, so PowerSync holds only a key for PowerSync tokens.

## The checks the plan named

| Check | What we found | Evidence |
| --- | --- | --- |
| The webhook route | Signature checked on the raw body before anything is read; 1 MB limit; an event handled once; state fetched from Stripe, never taken from the event | `apps/server/src/stripe/webhook.ts:52-80`; tests in `billing.test.ts` |
| Checkout redirects | Success, cancel and portal return addresses are built from `PUBLIC_URL` on the server, never from the request | `apps/server/src/stripe/billing.ts:285`, `api.ts:195-214` |
| Billing actions are owner-only | Buying and managing check the role is owner on the server; admins see the plan but can't buy | `apps/server/src/plans/route.ts:136-152` |
| Deletion and purge | A workspace is deleted only by an owner who types its name; an account only by its person within 10 minutes of signing in. Every table is accounted for by a test, and a table added later without its purge fails it; the account's sessions go with it | [decision 0092](decisions/0092-deleting-workspaces-and-accounts.md); `deletion.test.ts` |
| Backups encrypted and locked | Both encrypted with a passphrase kept apart from the bucket; versioning and Object Lock in governance mode, still to be tried against the real bucket; the restore drill runs in CI | [decision 0093](decisions/0093-backups.md); `deploy/backup/test.sh` |
| The CSP, in its places | The site's header (Caddy), `index.html`'s `<meta>`, the import check's own stricter policy, and the read-only link page's (`/s/*`). This PR adds `base-uri`, `form-action` and `object-src` to the first two and pins them with tests that fail if they differ, if `unsafe-eval` appears, or if HSTS or the other headers go. Uploads get `default-src 'none'; sandbox` from the server | `deploy/staging/Caddyfile`; `apps/web/src/install/caddy.test.ts`; `apps/web/src/check/csp.ts`; `apps/server/src/app.ts` |
| Rate limits | Better Auth's per-IP limits, kept in Postgres and keyed by the proxy's address header (never `X-Forwarded-For`); sign-in code requests, wrong codes and mails counted an hour per address and per client (M7 PR 6e, [decision 0095](decisions/0095-sign-in-codes.md)); AI by workspace and person | `apps/server/src/better-auth.ts:88`; `codes.ts`; `config.ts` |
| The 64 KB body limit | Fastify's limit for every route; larger bodies only where they're needed and each with its own limit (uploads, imports, the Stripe webhook's 1 MB, MCP) | `apps/server/src/app.ts` (`bodyLimit: 64 * 1024`) |
| Cookies | Better Auth's session cookie: `__Secure-`, HttpOnly, Secure, Lax, 7 days. The invite cookie: since this PR `__Host-` in production, so no sibling subdomain or plain-HTTP response can plant one | `accounts.test.ts` (production cookie test) |

## Signing in and sessions

Written down here because the review found it wasn't (V7.1.1, V7.1.2, V7.1.3, V7.6.1):

- **How long a session lasts:** 7 days from sign-in, however active it is. Nothing extends it (since this PR, when refresh was turned off), and there is no shorter idle limit. Seven days is within NIST SP 800-63B's limits for a single-factor sign-in (AAL1, which sets no idle limit), and the action that matters most asks again: deleting an account needs a sign-in from the last 10 minutes. PR 6b decided against an idle limit ("Accepted, with reasons").
- **How many at once:** no limit. Each browser and device that signs in has its own session. Signing out ends that one only. Since PR 6b the account screen lists them, with "Sign out" for each and "Sign out everywhere else"; signing in again ends the session the browser had; and `admin sign-out` ends one account's sessions or everyone's.
- **Google:** a session here is our own. Signing out of Google ends nothing here, and signing out here ends nothing at Google. We ask Google which account to use (`prompt=select_account`), not to sign in again.
- **Sync tokens:** 15 minutes each, renewed by the app while the session lasts. Since PR 6b a page token names its session: when the session ends (signed out, ended from the list, by signing in again or by `admin sign-out`), apps/sync closes its pages at once and refuses its tokens. PowerSync tokens still read rows until they expire, up to 15 minutes; writes stop at once.

## What the review found

No high-severity finding. Workspace isolation held everywhere the reviewers looked: sync, PowerSync, database tables, comments, favorites, notifications, history, attachments, imports, tokens, OAuth consent, AI, templates, search and every MCP tool.

### Fixed in this PR

Each with tests that fail without the fix.

| Finding | Severity | Fix | Where |
| --- | --- | --- | --- |
| The images carried hundreds of known vulnerabilities: patch-pinned bases, no package upgrades, the whole development install and npm in the app image | High | Bases follow their minor releases; packages upgraded at build; the app image holds production dependencies only, without npm or corepack; Trivy in CI | `deploy/staging/Dockerfile`, `deploy/backup/*.Dockerfile`, decision 0094 |
| No general dependency, secret or image scan (V15.1.1, V15.2.1) | Medium | gitleaks and OSV-Scanner on every pull request and weekly, Trivy weekly and when an image changes, ZAP weekly; deadlines above | `.github/workflows/ci.yml` |
| `cross-spawn` below 7.1.1 in build tools | Medium | Overridden to 7.1.x | `pnpm-workspace.yaml` |
| The main CSP set no `base-uri`, `form-action` or `object-src`, and no `Permissions-Policy` was sent (ZAP) | Low | Set in the header and in `index.html`; tests pin every site-wide header and keep the `<meta>` policy equal to the header's (V3.4.1, V1.3.2) | `deploy/staging/Caddyfile`, `apps/web/index.html`, `caddy.test.ts` |
| A token signed for longer than an hour was accepted by the verifier, though we never issue one (V9.2.1) | Low | Refused, as is one that expires before it was issued | `packages/tokens` |
| A service started without `NODE_ENV` ran with the development secrets, which are in this repository (V9.1.3) | Low | Each service refuses to start unless `NODE_ENV` says production, development or test; the images, `pnpm dev`, the admin script and the e2e stack say which | `runMode` in `packages/tokens`; each `bin.ts` |
| A spent OAuth code sent again ended the connection before the app and verifier were checked, so whoever saw the code could end it (V10.4) | Low | Checked first; without them it's a plain refusal | `apps/server/src/oauth/grants.ts` |
| Reading or cancelling an import took a request with no body, which a cross-site page can send without the browser asking first (V3.5.2) | Low | They take an empty JSON body, as the app already sent | `apps/server/src/imports/routes.ts` |
| The invite cookie had no prefix, so a sibling subdomain could plant one and have someone join its workspace (V3.3.1) | Low | `__Host-fw_invite` in production | `apps/server/src/better-auth.ts`, `app.ts` |
| Query strings were logged, with unsubscribe tokens and Google's code and state in them, including in Fastify's message for an unknown path (V14.2.1) | Low | Requests are logged by path only, and an unknown path gets our own 404, which logs nothing | `logOptions` in `apps/server/src/app.ts` |
| Sessions could be extended indefinitely: Better Auth's `get-session`, which the API forwards, pushed the end out 7 days whenever asked a day after the last time, so a copied cookie asked daily never ended. Decision 0018 said sessions were refreshed daily, which no part of the app did (V7.1.1, V7.3.1, V7.3.2) | Medium | Refresh turned off: a session ends 7 days after sign-in; a test asks a 6-day-old session and checks its end didn't move. The session policy is written down above, and decision 0018 corrected | `apps/server/src/better-auth.ts`, `accounts.test.ts` |

### Left for later PRs

In the order we'd take them. Each is in [docs/tasks.md](tasks.md).

| PR | What | Severity | Requirement |
| --- | --- | --- | --- |
| 6b | **Sessions.** Done in [PR 6b](design/m7-6b-sessions.md): signing in ends the old session; a list of sessions with "sign out everywhere else"; `admin sign-out`; the session in sync tokens, so apps/sync drops them at sign-out; no idle limit, accepted. | Medium | V7.2.4, V7.3.1, V7.4.1, V7.4.5, V7.5.2 |
| 6e | **Sign-in codes.** Done in [PR 6e](design/m7-6e-codes.md) ([decision 0095](decisions/0095-sign-in-codes.md)): a live code sent again rather than replaced, encrypted, and never working past 10 minutes; requests, wrong codes and mails counted per address and client, with IPv6 by /48. | Medium | V6.1.1 |
| 6f | **One secret per token audience**, so PowerSync holds only a key for its own tokens. Hardening: V9.2.4 is met, since every token names one audience. | Low | V9.2.4 |
| 6f | **OAuth:** store and enforce each client's registered grant types. | Low | V10.4.4 |
| 6c | **Malware scanning of uploads and imports**, as a separate service (ClamAV is GPL-2.0, so it runs unlinked beside the server, with its own decision record). | Medium | V5.4.3 |
| 6d | **Signing out offline** leaves the person's data on the device when the server can't be reached. Clearing it anyway would leave the session cookie valid, which the app can't delete; the fix needs a design. | Medium | V14.3.1 |
| 6d | Match an inline image's extension to its type; a plain answer for a GET to `/sync`; an "Input rules" section and a per-role field table in security.md. | Low | V5.2.2, V4.1.1, V2.1.1, V8.1.2 |
| — | **Vitest 4**, which clears the test-tool advisories in `osv-scanner.toml` and tinypool in the app image, before 2027-03-17. **PowerSync** past ws 8.22 once released, before 2027-01-31. | — | V15.2.1 |

### Accepted, with reasons

- **Google's ID token isn't checked for audience, issuer or signature** (V10.5.4). Better Auth takes it straight from Google's token endpoint over TLS, for a code we just exchanged with our client secret; it never comes from the browser. Checking it would only matter if that connection were compromised.
- **A connected app's level or lifetime can't be changed in place** (V10.7.3); revoke and reconnect. Few enough people connect apps that this is fine for the beta.
- **Slack's state is bound to the account, not the browser** (V10.1.2): Slack's answer is only taken from the same account, signed in, and the code is single use at Slack. A second browser of the same person is not an attacker.
- **pgBackRest's cipher is unauthenticated** (V11.3.2); Object Lock is the control, as above.
- **Content-Security-Policy allows images from any HTTPS or HTTP site**, so pages can show images people link to. Scripts, styles, connections and frames stay limited to our own origin.
- **No idle limit on sessions** (V7.3.1; PR 6b): a session ends 7 days after sign-in, however it's used. One short enough to matter (hours) would sign people out between working days in a tool they open daily, and one of days adds little to 7. NIST SP 800-63B sets no idle limit at AAL1. Better Auth has none either, and turning refresh off removed the tracking of last use one would need. Signing out, the list of sessions and `admin sign-out` now end a session everywhere at once.
- **No Cross-Origin-Embedder-Policy**: `require-corp` would block those images, and the app uses nothing that needs cross-origin isolation.

## OWASP Top 10:2025 and API Security Top 10 2023

Where each risk is covered: by requirements in the table below, or, where the matching ASVS requirements are above Level 1 and outside this review's scope, by what we have and where it's written down. Where a gap is open, the later PR is named.

| Risk | Covered by | Open |
| --- | --- | --- |
| A01:2025 Broken Access Control | V8 (all Met at Level 2 but V8.1.2's documentation), V3.5 | 6d (V8.1.2) |
| A02:2025 Security Misconfiguration | V13.4.1, V3.4, V12; the image and ZAP scans | — |
| A03:2025 Software Supply Chain Failures | V15.1, V15.2; OSV-Scanner, Trivy, gitleaks, the license audit, Better Auth's advisories | Vitest 4, PowerSync's ws |
| A04:2025 Cryptographic Failures | V11, V12, V9.1 | pgBackRest's cipher, accepted |
| A05:2025 Injection | V1.2, V1.3, V1.5; parameterized SQL throughout, parse5 for HTML imports, our own document schema | — |
| A06:2025 Insecure Design | V2.1, the threat model above | 6d's input-rules section |
| A07:2025 Authentication Failures | V6, V7 | — |
| A08:2025 Software or Data Integrity Failures | V15.2, V9, the Stripe webhook check, the sync update gate | — |
| A09:2025 Security Logging and Alerting Failures | V16 has no Level 1 requirements, so it wasn't reviewed. What we have: Fastify's request log (paths only, since this PR, V14.2.1), mail to the operator when backups stop or billing fails, and the activity log for tokens | A V16 pass at Level 2 after the beta |
| A10:2025 Mishandling of Exceptional Conditions | V2.3.1; V16.5 is above Level 1 and wasn't reviewed. Errors answer with our own messages, never a stack trace, and the import, deletion and backup jobs refuse steps out of order | As A09 |
| API1:2023 Broken Object Level Authorization | V8.2.2, V8.4.1 | — |
| API2:2023 Broken Authentication | V6, V7, V9, V10 | 6f |
| API3:2023 Broken Object Property Level Authorization | V8.2.3, V15.3.1 | — (Better Auth's answers filtered in 6b) |
| API4:2023 Unrestricted Resource Consumption | V2.4 is above Level 1; we have the 64 KB body limit, rate limits, AI caps, and upload and import limits (security.md) | — |
| API5:2023 Broken Function Level Authorization | V8.2.1, billing owner-only | — |
| API6:2023 Unrestricted Access to Sensitive Business Flows | V6.1.1; billing owner-only, AI caps, invite and code limits | — (V6.1.1 met in 6e) |
| API7:2023 Server Side Request Forgery | The matching ASVS requirement is above Level 1. Link cards are fetched only from public addresses on the usual ports, never our own site, with the same answer whatever goes wrong (security.md, "Link cards' titles") | — |
| API8:2023 Security Misconfiguration | V13.4.1, V3.4, V12 | — |
| API9:2023 Improper Inventory Management | Every route is ours and registered in its own file; of Better Auth's, only an allowlist is reachable (`AUTH_ROUTES`) | — |
| API10:2023 Unsafe Consumption of APIs | V10; the Stripe webhook check, and billing state fetched from Stripe rather than taken from events | — |

## The requirements

Status as of this PR: **Met**, **Partly**, **Not met** or **N/A**, with our answer and where to see it. "M7 PR 6" in an answer marks a status changed by this PR, "M7 PR 6b" one changed by [PR 6b](design/m7-6b-sessions.md), and "M7 PR 6e" one changed by [PR 6e](design/m7-6e-codes.md). Evidence is as the reviewers read it, before this PR's fixes, so a line number may have moved a few lines.


Of 117 requirements: 87 Met, 13 Partly, 1 Not met, 16 N/A, after M7 PR 6e (86, 14, 1 and 16 after PR 6b; 82, 17, 2 and 16 after PR 6). Before PR 6's fixes the reviewers counted 73 Met, 22 Partly, 5 Not met and 16 N/A (V5.2.2 counted as Partly).

### V1 Encoding and Sanitization

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V1.2.1 | 1 | Met | The server builds HTML in only two places, the unsubscribe page and the notification email, and both escape every person-supplied value. File names in Content-Disposition are reduced to safe ASCII with a separate RFC 8187 UTF-8 form. Everything else is JSON, or React, which escapes by default. | `packages/notify/src/email.ts:29,50-66` (`escapeHtml` on every value); `apps/server/src/unsubscribe.ts:64,72`; test `apps/server/src/unsubscribe.test.ts:93` (`Ada &amp; &lt;Co&gt;`); `apps/server/src/attachments/kind.ts:45-49`, test `apps/server/src/attachments/kind.test.ts:50` (quotes and backslash replaced); Slack text escaped at `packages/notify/src/slack.ts:28-30,41` |
| V1.2.2 | 1 | Met | Every URL a document, cell or card stores must be http, https or mailto with no credentials and no control or invisible characters. The sync gate checks this again on raw Yjs updates. Paths and queries are built with `encodeURIComponent` or `URLSearchParams`. OAuth redirect URIs must be https, or http to loopback only. | `packages/editor/src/url.ts:18-31`; `packages/editor/src/schema.ts:276-283` (paste/import drops unsafe links); `packages/editor/src/validate.ts:66,94,106`; gate test `apps/sync/src/gate.test.ts:116-117` (`javascript:` link and `data:` card refused); cells `packages/schema/src/cells.ts:23-31`, test `packages/schema/src/cells.test.ts:136`; `apps/web/src/workspace/Workspace.tsx:105`, `apps/web/src/attachments/source.ts:16`; `apps/server/src/slack/routes.ts:75`; `apps/server/src/oauth/clients.ts:57-58` |
| V1.2.3 | 1 | Met | JSON is always produced with `JSON.stringify` or Fastify's serializer, and the streamed NDJSON is one stringified object per line. No server-rendered page contains inline script. | `apps/server/src/ai/chat.ts:225`, `apps/server/src/ai/route.ts:445`; a search for hand-built JSON strings in `apps/` and `packages/*/src` found none; the unsubscribe page has no script, and its CSP is `default-src 'none'` (`apps/server/src/unsubscribe.ts:42`) |
| V1.2.4 | 1 | Met | Every query uses `pg` placeholders, and Better Auth uses Kysely. Each interpolation into SQL is a constant, a fixed table name from a TypeScript union, or an identifier checked against a strict regex. | e.g. `apps/server/src/search/route.ts:96` (user terms as `$3/$4`); `apps/server/src/upload/databases.ts:71-77` (table from `DatabaseTable` union); `packages/db/src/powersync.ts:29,49` (identifier regex) and `:74` (`format('%I','%L')`); `apps/server/src/notification-delivery.ts:35` (table is a two-value literal) |
| V1.2.5 | 1 | N/A | The runtime services never start OS processes. `child_process` appears only in tests, benchmarks and e2e helpers. | A search of `apps/server/src`, `apps/sync/src` and `packages/*/src` finds `child_process` only in `*.test.ts` files; the other uses are under `apps/web/bench` and `apps/web/e2e` |
| V1.3.1 | 1 | Met | Untrusted HTML never comes back out as HTML. Imports are parsed with parse5 (scripting off) and mapped element by element onto our own schema, and scripts, frames, SVG, event handlers and the like are dropped and reported. Paste goes through ProseMirror's schema parse rules. The sync gate validates the result again. | `packages/import/src/readers/html.ts:2,15,165-166,487,530`; tests `packages/import/src/readers.test.ts:130,157,162`; `packages/editor/src/schema.ts:276-283`; `apps/sync/src/gate.test.ts:116-117` |
| V1.3.2 | 1 | Met | There is no `eval`, `new Function` or string-form `setTimeout` in product code. The formula engine is a parser and evaluator, not code generation. The production CSP allows only `'wasm-unsafe-eval'`, which PowerSync's SQLite needs. **M7 PR 6:** `base-uri`, `form-action` and `object-src` added; the `<meta>` policy is kept equal to the header by a test. | A search for `eval(`, `new Function` and `innerHTML` in `apps/*/src` and `packages/*/src` finds only test helpers; `deploy/staging/Caddyfile:28`. Gap: no test pins the main app's CSP (now pinned, as this row says) |
| V1.5.1 | 1 | N/A | Nothing parses XML. XHTML from link previews and HTML imports goes through parse5, an HTML parser with no DTD or external entities. YAML front matter is not XML. | Dependencies in `packages/import/package.json` and `apps/server/package.json` (parse5, yaml, remark; no XML parser); `apps/server/src/previews/fetch.ts:112` (XHTML treated as HTML) |

### V2 Validation and Business Logic

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V2.1.1 | 1 | Partly | The rules exist as code: Fastify JSON schemas, Zod and cell validators in `packages/schema`, and `parseDoc` in `packages/editor`. A few limits appear in docs/security.md. No document lists the expected structure and limits for each input. | `docs/security.md` sections "Uploads and imports" and "Link cards' titles" give some limits; the rest is only in code (`apps/server/src/app.ts:111-118,334-345`, `packages/editor/src/validate.ts`, `packages/schema/src/cells.ts`) |
| V2.2.1 | 1 | Met | Inputs that drive decisions are checked against allowlists and ranges: role enums, invite days and uses, OTP digits, the Google return target, plan IDs and import choices. Fastify refuses unknown fields and never coerces types. | `apps/server/src/app.ts:111-118,166-168,334-345`; tests `apps/server/src/accounts.test.ts:267-281` (unknown fields and form bodies refused), `:341` (`days: 0` gives 400); `apps/server/src/deletion/route.test.ts:180` (extra field gives 400) |
| V2.2.2 | 1 | Met | All validation that matters runs on the server: the API's schemas, the upload endpoint's per-row checks, and the sync service's update gate, which validates each client Yjs update before applying it. Client-side checks only help the user. | `apps/sync/src/gate.ts:221-245,301`; `apps/sync/src/gate.test.ts:116-117`; `apps/server/src/upload/databases.ts`, `apps/server/src/upload/parse.ts` |
| V2.3.1 | 1 | Met | Multi-step flows are state machines enforced on the server. An import moves uploading, reading, ready, writing only through compare-and-set transitions. Redeeming an invite needs the cookie from the start step. Deleting an account needs a fresh sign-in. OAuth needs the code with PKCE. | `apps/server/src/imports/routes.ts:152-195` (`transition(... ["uploading"] ...)`); tests `apps/server/src/imports/imports.test.ts:368,386,388,401,432` (409 out of order); `apps/server/src/accounts.test.ts:359`; `apps/server/src/deletion/route.ts:72-76`, test `apps/server/src/deletion/route.test.ts:259` |

### V3 Web Frontend Security

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V3.2.1 | 1 | Met | Uploaded files are served with nosniff, a sandboxed `default-src 'none'` CSP and `Cross-Origin-Resource-Policy: same-origin`, and as `attachment` unless the magic bytes say PNG, JPEG, GIF or WebP. The import check page runs under `connect-src 'none'`. | `apps/server/src/app.ts:494-503`; `apps/server/src/attachments/kind.ts:16-22,45-49`; tests `apps/server/src/attachments/attachments.test.ts:131,349`; `deploy/staging/Caddyfile` `/check/*` block, test `apps/web/src/check/csp.test.ts` |
| V3.2.2 | 1 | Met | The web app renders user text through React or DOM `textContent`, and there is no `dangerouslySetInnerHTML` or `innerHTML` sink in product code. Editor node views set text with `textContent`, and page titles that contain markup are shown literally. | `packages/editor/src/tiptap/attachments.ts:112,168,173`; test `packages/editor/src/tiptap/refviews.test.ts:78` (title `<img src=x onerror=...>`); a search of `apps/web/src` for `innerHTML` and `dangerouslySetInnerHTML` found nothing |
| V3.3.1 | 1 | Met | Better Auth's cookies get Secure and the `__Secure-` prefix in production, and a test checks this. Our own `fw_invite` cookie gets Secure in production but has neither `__Secure-` nor `__Host-`. **M7 PR 6:** the invite cookie is `__Host-fw_invite` in production. | `apps/server/src/better-auth.ts:86`; test `apps/server/src/accounts.test.ts:430-444`; gap at `apps/server/src/app.ts:287-288`, with the name at `apps/server/src/better-auth.ts:18` |
| V3.4.1 | 1 | Met | Caddy sends `Strict-Transport-Security: max-age=31536000` (one year) site-wide, on proxied API responses too. Coolify uses the same Caddyfile behind its TLS proxy. includeSubDomains is missing, but that is an L2 requirement. **M7 PR 6:** now pinned by tests in `apps/web/src/install/caddy.test.ts`. | `deploy/staging/Caddyfile:20`; `deploy/coolify/docker-compose.yml:168-175` (same proxy image). No test asserts the header (now pinned, as this row says) |
| V3.4.2 | 1 | Met | The API sends no CORS headers except `*` on the OAuth discovery, register and token endpoints. Those read no cookies, never allow credentials, and return tokens only to whoever holds the code and PKCE verifier. The MCP endpoint and the rest of the API send none. | `apps/server/src/oauth/route.ts:79,113-125`; tests `apps/server/src/oauth/route.test.ts:673-674` (no `allow-credentials`) and `apps/server/src/mcp/route.test.ts:148` (no ACAO) |
| V3.5.1 | 1 | Met | Where preflight isn't the defence, origin is checked some other way. Better Auth's origin check is forced on, and OAuth consent routes require our exact Origin. The unsubscribe POST, Stripe webhook and Slack callback authenticate with a signature or signed state. Sync and PowerSync use bearer tokens, not cookies. | `apps/server/src/better-auth.ts:88`; test `apps/server/src/accounts.test.ts:310` (sign-out from another origin gives 403); `apps/server/src/oauth/route.ts:127-129`, test `apps/server/src/oauth/route.test.ts:328`; `apps/server/src/unsubscribe.ts:26-32`; `apps/sync/src/server.ts:449-460` |
| V3.5.2 | 1 | Met | Most routes need a JSON body or the `x-workspace-id` header, which forces a preflight, and form and text bodies get 415. POST routes that take no body and no custom header still accept a CORS-simple request. For those, only SameSite=Lax stands in the way. **M7 PR 6:** the import routes now take an empty JSON body; the two token routes that take none answer with a token a cross-site page can't read. | `apps/server/src/app.ts:166-168`, test `apps/server/src/accounts.test.ts:280-281`; gaps at `apps/server/src/imports/routes.ts:152,187`, `apps/server/src/app.ts:248,260` (see "What the review found"); a scratch Fastify check confirmed a bodyless POST with no content type reaches a route with no body schema (200) |
| V3.5.3 | 1 | Met | Every state-changing route uses POST, PUT or DELETE. The GET routes only read, apart from the OAuth/Google/Slack callbacks, which are protected by state. Opening the unsubscribe link only shows a button, and a test checks that GET and HEAD change nothing. | Route list from searching for `app.get` in `apps/server/src`; test `apps/server/src/unsubscribe.test.ts:53`; Slack callback state and same-person check at `apps/server/src/slack/routes.ts:80-89` |

### V4 API and Web Service

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V4.1.1 | 1 | Partly | Our own routes set a type, with `charset=utf-8` on every text type we write (HTML, CSV, NDJSON), and attachments are sent only as an image type or `application/octet-stream`. The gap is the sync service: a plain GET to `/sync` gets Hocuspocus's built-in "Welcome to Hocuspocus!" reply as `text/plain` with no charset. | `apps/server/src/unsubscribe.ts:44`, `apps/server/src/ai/route.ts:351,434`, `apps/server/src/ai/chat.ts:219`, `apps/server/src/app.ts:505` (test `attachments.test.ts:117-159` asserts `content-type`). Gap: `node_modules/.pnpm/@hocuspocus+server@4.9.0.../dist/hocuspocus-server.esm.js:1759`, reached through `deploy/staging/Caddyfile:67-69`; `apps/sync/src/server.ts:439` sets no `onRequest`. |
| V4.4.1 | 1 | Met | The client opens the page socket as `wss://` on the page's own origin whenever the page is on https. Production refuses a non-https `PUBLIC_URL`, and Caddy sends HSTS. | `apps/web/src/workspace/connection.ts:27-30`, test `connection.test.ts:28`; `apps/server/src/config.ts:138`; `deploy/staging/Caddyfile:20`. |

### V5 File Handling

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V5.1.1 | 2 | Met | The security page states the limits: 25 MB a file, plan storage, 500 MB and 5,000 files an import. It also says that any type may be uploaded, that only sniffed PNG, JPEG, GIF and WebP display inline, and that everything else is a sandboxed download. Imports drop scripts, frames and SVG. No malware detection exists, and the docs don't claim any (see V5.4.3). | `docs/security.md:29-38`; `docs/decisions/0060-attachments.md` ("Kinds are sniffed", "Serving"). |
| V5.2.1 | 1 | Met | Uploads are counted as they stream. The server refuses anything over 25 MB, and drops the connection once a sender passes about 4x that. A declared `content-length` over the limit is refused before reading. Import pieces are 8 MB, with 500 MB and 5,000 files a job, all counted against storage quota under a lock. | `apps/server/src/attachments/files.ts:65-96`, `apps/server/src/app.ts:455-462`, `apps/server/src/imports/jobs.ts:28,180-203`, `apps/server/src/imports/raw.ts:49-76`; tests `attachments.test.ts:241` (over limit, declared or not), `:329` (exactly the limit), `:364` (concurrent quota), `raw.test.ts:73`. |
| V5.2.2 | 1 | Partly | The one decision a file drives, whether to render it inline, comes from its magic bytes, never from its name or claimed type. Other files aren't checked against their extension: a PNG named `x.html`, or a `.pdf` that holds HTML, is accepted, kept under that name, and served with that name in `Content-Disposition`. Met at Level 1; Partly at Level 2. | `apps/server/src/attachments/kind.ts:16-22`, `attachments.ts:72`, `imports/write.ts:234`; tests `kind.test.ts:10,30,55`, `attachments.test.ts:149`. Gap: no extension/content check in `kind.ts`; `safeName` keeps any extension. |
| V5.2.3 | 2 | Met | The ZIP reader stops at 5,000 entries, and checks each entry's declared size against the caller's limit before inflating. It counts inflated bytes and aborts past the declared size, so a lying header can't overshoot. Nested ZIPs are not opened. The whole import is held to 500 MB uncompressed. Office files (docx) are never unpacked. | `packages/import/src/archive/zip.ts:124-174,181-220`, `packages/import/src/archive/gather.ts:54-67`, `apps/server/src/imports/write.ts:87` (25 MB per stored attachment); tests `zip.test.ts:105,112,196,231,291`. |
| V5.3.1 | 1 | Met | Uploaded bytes sit outside any web root (`/var/lib/attachments`, mode 700) under hash names. They are only ever streamed back by the API route, as an image or octet-stream with `nosniff` and a sandbox CSP. Caddy serves files only from `/srv`, the web build. | `deploy/staging/Dockerfile:29,35`, `deploy/staging/Caddyfile:113-127`, `apps/server/src/app.ts:476-507`; test `attachments.test.ts:117,149`. |
| V5.3.2 | 1 | Met | Disk paths never use the user's name. Attachments go under `sha256(workspace)/xx/<sha256 of content>` (the hash is regex-checked), and import pieces under `sha256(path)` in a folder named by a regex-checked job id. The uploaded name is only stored as a display name. | `apps/server/src/attachments/files.ts:44,48,60-63`, `apps/server/src/imports/raw.ts:35-43`; tests `raw.test.ts:82-83,105-110` (`../etc`, `../../escape`), `attachments.test.ts:338-341`. |
| V5.4.1 | 2 | Met | The name from the query string is cut to its last path part, NFC-normalised, and stripped of control and bidi characters. It is capped at 255 and defaults to "file". Every download sets `Content-Disposition` with that name. | `apps/server/src/attachments/kind.ts:32-40`, `apps/server/src/app.ts:502`; tests `attachments.test.ts:338-350`, `kind.test.ts:38-53`. |
| V5.4.2 | 2 | Met | `Content-Disposition` follows RFC 6266/8187. Its ASCII fallback has quotes, backslashes and non-ASCII replaced, and the RFC 8187 `filename*` is percent-encoded. A CSV export uses a name built only from a validated month. | `apps/server/src/attachments/kind.ts:46-50`, `apps/server/src/ai/route.ts:351`; tests `kind.test.ts:49,70`, `attachments.test.ts:349`. |
| V5.4.3 | 2 | Not met | No antivirus or malware scan runs on attachments or imported files. The risk is reduced, not removed, because non-images are never rendered on our origin. A guest with edit rights can still plant a known-malicious file for members to download. | None found: no scanner in `apps/server/src/attachments/`, `imports/`, `deploy/`; `docs/design/m7-beta.md:42` says there is no scan. |

### V6 Authentication

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V6.1.1 | 1 | Met | Rate limits for sign-in codes are documented: 3 tries per code, 5 requests an hour per address, and Better Auth's per-IP limits, kept in Postgres and keyed by the proxy's IP header. Nothing covers how someone could deliberately keep another person from signing in, and the controls allow it (see "The threat model"). **M7 PR 6e:** documented in [decision 0095](decisions/0095-sign-in-codes.md): a live code is sent again rather than replaced, and requests, wrong codes and mails are counted per address and per client (IPv4, or IPv6 /48), so a lockout takes five clients, not one; that residual is written down, with Google sign-in as the way round it. Tests: `codes.test.ts`. | docs/decisions/0018-m2-dependencies-and-providers.md:49-61, :183; docs/design/m2-sync.md:58-66; apps/server/src/codes.ts; app.ts (the auth routes); codes.test.ts |
| V6.2.1 | 1 | N/A | There are no passwords. | better-auth.ts:63; accounts.test.ts:258 (password routes 404) |
| V6.2.2 | 1 | N/A | There are no passwords. | same |
| V6.2.3 | 1 | N/A | There are no passwords. | same |
| V6.2.4 | 1 | N/A | There are no passwords. | same |
| V6.2.5 | 1 | N/A | There are no passwords. | same |
| V6.2.6 | 1 | N/A | There are no password fields. | same |
| V6.2.7 | 1 | N/A | There are no passwords. | same |
| V6.2.8 | 1 | N/A | There are no passwords. | same |
| V6.3.1 | 1 | Met | Matches the documentation: 8-digit codes, 3 tries each, hashed, 5 minutes; 5 requests an hour per address; Better Auth's per-IP limits in the database, read only from the proxy's IP header. Tests fail if the try limit or the per-address limit breaks. **M7 PR 6e:** now 30 tries per code, counted 6 an hour per client and 30 per address; codes encrypted and sent again; 5 requests an hour per client and 30 per address ([decision 0095](decisions/0095-sign-in-codes.md)); `codes.test.ts` fails if any limit breaks. | better-auth.ts:83,89,111-115; app.ts:363-369,416-418; accounts.test.ts:245 (3 tries), :378 (per address), :566; better-auth.test.ts:35 (pins settings); apps/server/src/codes.ts; app.ts (the auth routes); codes.test.ts |
| V6.3.2 | 1 | Met | No migration or start-up path creates an account. Accounts are created only while an invite is being redeemed. Seeded users exist only in the test harness and a benchmark. | better-auth.ts:97-99; better-auth.test.ts:77; accounts.test.ts:234; apps/sync/src/harness.ts:37 (test only) |
| V6.4.1 | 1 | Met | Sign-in codes come from Better Auth's CSPRNG with rejection sampling. They are 8 digits, valid for 5 minutes (never more than 10 from when they were made, when sent again), used up on success, and stored encrypted (M7 PR 6e). Invite secrets are 32 random bytes and expire (14 days by default). Neither can become a password. | better-auth.ts:111-115; node_modules better-auth/dist/plugins/email-otp/otp-token.mjs:67, @better-auth/utils/dist/random.mjs; apps/server/src/secrets.ts:4; invites.ts:10; accounts.test.ts:205,245 |
| V6.4.2 | 1 | Met | There are no password hints or security questions. Sign-in is by emailed code or Google only. | better-auth.ts:62-66; app.ts:111-119 |

### V7 Session Management

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V7.1.1 | 2 | Met | The docs give a 7-day session "refreshed daily". That is wrong (sessions are never refreshed), no inactivity timeout or absolute limit is stated as such, and nothing is justified against NIST 800-63B. **M7 PR 6:** written down under "Signing in and sessions", and decision 0018 corrected. | 0018:66,178; app.ts:207,214 |
| V7.1.2 | 2 | Met | Any number of parallel sessions per account is allowed, and no document says so or says what should happen. **M7 PR 6:** written down under "Signing in and sessions"; a list of sessions comes in 6b. **M7 PR 6b:** the account screen lists them, and any can be ended. | grep of docs/ for concurrent/parallel sessions finds nothing |
| V7.1.3 | 2 | Met | Google's integration is documented in detail (state, linking, tokens kept out of the database). Nothing says how our session relates to the Google session: whether signing out of Google ends ours, or when Google must re-authenticate the person. **M7 PR 6:** written down under "Signing in and sessions". | 0018:185-201; better-auth.ts:66 |
| V7.2.1 | 1 | Met | The server checks every session cookie against Better Auth's session table. apps/sync verifies HS256 signature, algorithm, audience and expiry on the server. | app.ts:206-217; packages/tokens/src/index.ts:104-127; packages/tokens/src/index.test.ts:90,103,154; apps/sync/src/server.test.ts:204 |
| V7.2.2 | 1 | Met | Session tokens are made fresh at each sign-in. Sync and PowerSync tokens are signed per request and last 15 minutes. No static key stands in for a user session. | app.ts:122,248-253,260-268; app.test.ts:247 (new token each time) |
| V7.2.3 | 1 | Met | The session token is 32 characters drawn by `crypto.getRandomValues` from 62 symbols, about 190 bits, and unique in the table. | node_modules better-auth/dist/db/internal-adapter.mjs:343; @better-auth/core/dist/utils/id.mjs; packages/db/migrations/0004_accounts.sql:13 (`token ... unique`) |
| V7.2.4 | 1 | Met | Each sign-in makes a new session and cookie, but the session the browser held before stays valid in the database until it expires, including after the fresh sign-in that account deletion requires. **M7 PR 6b:** signing in, by code or Google, ends the session the browser came with; a cookie whose signature fails names no session and ends nothing. Tests: `sessions.test.ts`, `google.test.ts`. | email-otp/routes.mjs:407-408; callback.mjs:172; apps/web/src/workspace/Workspace.tsx:782 (re-auth flow) |
| V7.3.1 | 2 | Partly | There is no inactivity timeout. A session that is never used stays valid for the full 7 days, and the documented daily sliding refresh never runs. **M7 PR 6:** the 7-day absolute limit is written down and justified; an idle limit comes in 6b. **M7 PR 6b:** no idle limit, decided and accepted ("Accepted, with reasons"): one short enough to matter would sign people out between working days, and signing out and the list of sessions now end a session everywhere at once. | app.ts:207,214 (`disableRefresh: true`); web never calls get-session (apps/web/src/workspace/api.ts:266-271) |
| V7.3.2 | 2 | Met | Each session ends 7 days after sign-in, and the cookie's Max-Age is 7 days. This holds only because refresh never runs (see V7.3.1), and no test pins it. | better-auth.ts:21,76-77; accounts.test.ts:446 (Max-Age=604800) |
| V7.4.1 | 1 | Partly | Sign-out deletes the session row and the cookie, and later requests get a 401. Sync and PowerSync tokens already issued keep working, and open sync connections stay open, for up to 15 minutes, because sign-out sends no notice. **M7 PR 6b:** sign-out sends a notice, and sync tokens carry their session, so apps/sync closes that browser's pages at once and refuses its tokens after. PowerSync tokens can still read rows for up to 15 minutes, since PowerSync can't ask our database; writes go through apps/server and stop at once. Tests: `apps/sync/src/sessions.test.ts`, `apps/server/src/sessions.test.ts`. | better-auth sign-out.mjs:50-54; accounts.test.ts:198; app.ts:122; apps/sync/src/server.ts:587-608 (closes only at token expiry) |
| V7.4.2 | 1 | Met | Deleting an account cascades to its sessions in the same transaction and sends a notice that closes its sync connections. Removing someone from a workspace closes their connections there. | packages/db/migrations/0004_accounts.sql:13 (on delete cascade); apps/server/src/deletion/deletion.ts:263-266; deletion.test.ts:221-237; app.test.ts:178; apps/sync/src/revocation.test.ts:76 |
| V7.4.3 | 2 | N/A | No factor can be changed or removed: email change, unlinking and password routes aren't forwarded. (Google is linked automatically at a first Google sign-in with the same verified address.) | app.ts:111-119; accounts.test.ts:258 |
| V7.4.4 | 2 | Met | "Sign out" is in the sidebar footer and on the workspace's error and empty screens, and an end-to-end test uses it. The OAuth consent page only says in words to sign out first. | apps/web/src/workspace/Workspace.tsx:842,873,1213; apps/web/e2e/accounts.spec.ts:12; apps/web/src/oauth/ConsentPage.tsx:164 |
| V7.4.5 | 2 | Met | Owners and admins can remove a member, which cuts that member's access and connections at once, but the account's session lives on. The operator has no command to end one account's sessions or everyone's, short of SQL or rotating AUTH_SECRET. **M7 PR 6b:** `admin sign-out <email>` ends one account's sessions, and `admin sign-out --all` everyone's, closing their pages at once. Test: `admin.test.ts`. | apps/server/src/admin/admin.ts:20-50 (no such command); deploy/sign-in.md (rotating AUTH_SECRET breaks unsubscribe links) |
| V7.5.1 | 2 | Met | The only sensitive account change offered, deletion, needs a sign-in less than 10 minutes old; using the session doesn't count as signing in. Routes that would change the address or link accounts aren't exposed. | apps/server/src/deletion/route.ts:42,72-77; deletion.ts:22; app.test.ts:178; deletion/route.test.ts:173,256; accounts.test.ts:258 |
| V7.5.2 | 2 | Met | People can't see their active sessions or end any of them; there is no "sign out everywhere". Better Auth's list and revoke routes aren't forwarded, and the app has no screen for them. **M7 PR 6b:** the account screen lists each session (browser, when it began, which is this one) with "Sign out" for each other and "Sign out everywhere else"; ending one closes that browser's pages at once. Tests: `sessions.test.ts`, `Sessions.test.tsx`, e2e `accounts.spec.ts`. | app.ts:111-119; no UI in apps/web/src |
| V7.6.1 | 2 | Met | Our session is independent of Google's and lasts 7 days whatever Google does. `prompt=select_account` doesn't make Google re-authenticate, and this is neither documented nor tested. **M7 PR 6:** written down under "Signing in and sessions". | better-auth.ts:66; google.test.ts:137,227 |
| V7.6.2 | 2 | Met | A session starts only from the person's own action: a JSON POST with a code, or a Google round trip the app starts by POST, whose callback must match the state cookie set in the same browser. | app.ts:111-119,405-410; accounts.test.ts:307 (origin check); google.test.ts:193 (callback from another browser refused) |

### V8 Authorization

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V8.1.1 | 1 | Met | The role table (who can see and change which pages, members, links, tokens, AI, billing) and the per-page rules for guests, Private pages and read-only links are written down, and the code has the same table as named capabilities. | docs/security.md:5-27, 108-127, 142; packages/access/src/roles.ts:5-56 (ROLE_TABLE, `may`); docs/design/m2-sync.md ("Who can see what") |
| V8.1.2 | 2 | Partly | Some field-level rules are documented (guests never see other guests, a link's token hash never syncs, link viewers get no rows or presence, history only for editors), but there is no single statement of which columns each role may read or write; the real rules live in code (write allowlists, sync-rule projections). | docs/security.md:16-23; docs/design/m2-sync.md:96, 240; rules in code only: apps/server/src/upload/changes.ts:25, 213, 259; powersync/sync-config.yaml:22-113 |
| V8.2.1 | 1 | Met | Every API route resolves the session and role on the server and checks a named capability before acting; MCP checks the token, membership, MCP switch and token level on every call. | apps/server/src/app.ts:219-228 (`session`), 349; apps/server/src/tokens/route.ts:32-36; apps/server/src/plans/route.ts:130-140; apps/server/src/tokens/tokens.ts:208-236; apps/server/src/agent/tools.ts:85-89; tests: apps/server/src/upload/apply.test.ts:282, apps/server/src/tokens/activity.test.ts:157, apps/web/e2e/guest-isolation.spec.ts:162 |
| V8.2.2 | 1 | Met | Object ids from the client are always resolved through the caller's page access (row writes, comments, favorites, history, attachments, imports, tokens, MCP tools); a page the caller can't see answers exactly like a missing one. | apps/server/src/upload/apply.ts:244-287; apps/server/src/upload/databases.ts:55-61, 318-325; apps/server/src/agent/tools.ts:95-107; apps/server/src/imports/jobs.ts:117-126; apps/server/src/tokens/tokens.ts:187-194; tests: apps/server/src/upload/apply.test.ts:322, 348, 411; apps/server/src/history.test.ts:223; apps/server/src/attachments/attachments.test.ts:274; apps/sync/src/server.test.ts:204; apps/web/e2e/guest-isolation.spec.ts:127 |
| V8.2.3 | 2 | Met | Writes go through per-table column allowlists (workspace, kind, link token and creator can't be changed; derived columns are ignored or rejected), and reads go through sync rules that project fixed columns per role, so emails and link-token hashes never leave the server. | apps/server/src/upload/changes.ts:25, 94-97, 136-137, 233-247, 259; apps/server/src/upload/databases.ts:34, 64-66; powersync/sync-config.yaml:23, 36, 56; tests: apps/server/src/upload/apply.test.ts:431; apps/server/src/powersync.test.ts:144, 160 |
| V8.3.1 | 1 | Met | Decisions are made in apps/server, apps/sync (per-page check plus a read-only connection and update gate) and PowerSync sync rules; the client only renders what it was sent, and tests hit the endpoints directly as a hostile client would. | apps/sync/src/server.ts:449-494 (`readOnly` from server-side level); apps/server/src/app.ts:429-434; tests: apps/server/src/upload/apply.test.ts:282 ("directly against the endpoint"); apps/sync/src/revocation.test.ts:110, 149; apps/web/e2e/guest-isolation.spec.ts:127 |
| V8.4.1 | 2 | Met | Every route either takes the workspace from a header and checks membership, or loads the object and checks its workspace or the caller's access to it; MCP and AI pin the token's or header's workspace; we found no route or tool that loads by id without that check. | apps/server/src/app.ts:219-228; apps/server/src/agent/tools.ts:103; apps/server/src/ai/route.ts:386-389; apps/server/src/upload/databases.ts:98, 64-66; apps/server/src/oauth/grants.ts:145-146; tests: apps/server/src/upload/apply.test.ts:411, 521; apps/server/src/agent/tools.test.ts:237; apps/server/src/search/route.test.ts:184; apps/server/src/attachments/attachments.test.ts:229, 416; apps/server/src/tokens/tokens.test.ts:205; apps/sync/src/access.test.ts:141, 231; packages/access/src/pages.test.ts:50 |

### V9 Self-contained Tokens

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V9.1.1 | 1 | Met | The HMAC is recomputed and compared in constant time before the header or payload is even parsed. | packages/tokens/src/index.ts:104-111; test: packages/tokens/src/index.test.ts:90 (other secret, tampered payload) |
| V9.1.2 | 1 | Met | Only HS256 is used: the verifier always computes HMAC-SHA256 regardless of the header and then refuses any `alg` other than HS256; PowerSync's key entry is pinned to HS256 too. | packages/tokens/src/index.ts:63, 109-121; powersync/service.yaml:21-28; test: packages/tokens/src/index.test.ts:103 (alg none and others refused even with a matching signature) |
| V9.1.3 | 1 | Met | The key comes only from `TOKEN_SECRET` in the environment (refused if short, or the development secret in production); the `kid` header isn't used to pick a key and there is no `jku`/`jwk`/`x5u` handling. Two low hardening notes below. **M7 PR 6:** a service refuses to start unless `NODE_ENV` names its mode, so the development secret is never a silent default. | packages/tokens/src/index.ts:73-78, 104; apps/sync/src/config.ts:13-17; apps/server/src/config.ts:139; deploy/staging/Dockerfile:23; test: packages/tokens/src/index.test.ts:130 |
| V9.2.1 | 1 | Met | `exp` is required and enforced, `iat` in the future (over 60 s skew) is refused; no `nbf` is issued. The verifier does not cap the lifetime itself (low note below). **M7 PR 6:** the verifier now refuses a lifetime over an hour. | packages/tokens/src/index.ts:125-128; test: packages/tokens/src/index.test.ts:154 |
| V9.2.2 | 2 | Met | Purpose is carried by the audience: person sync tokens, PowerSync tokens and read-only-link tokens have different audiences and each verifier asks for its own; page-limited tokens only open their page. API and OAuth tokens are opaque and checked against the database, so they can't stand in for these. | packages/tokens/src/index.ts:13-20; apps/sync/src/server.ts:454-475; apps/server/src/app.ts:482; tests: apps/sync/src/links.test.ts:179 (link token passed off as a person's); apps/server/src/powersync.test.ts:200 |
| V9.2.3 | 2 | Met | Each service checks `aud` against a single fixed value: apps/sync the sync audience (link audience only on the link path), apps/server's attachment route the link audience, PowerSync its own audience list. | packages/tokens/src/index.ts:122; apps/sync/src/server.ts:454, 460; apps/server/src/app.ts:482; powersync/service.yaml:28; tests: packages/tokens/src/index.test.ts:90; apps/server/src/powersync.test.ts:200 |
| V9.2.4 | 2 | Met | One key signs tokens for three audiences, and every token carries exactly one `aud` naming its service, so a token can't be replayed elsewhere. The shared symmetric key does let each verifier mint for the others (low note below). | packages/tokens/src/index.ts:82-95; apps/server/src/app.ts:251, 265; apps/server/src/links.ts:83; deploy/staging/powersync.sh:9-16 |

### V10 OAuth and OIDC

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V10.1.1 | 2 | Met | The browser never holds an OAuth token. Google's tokens are discarded on write. Slack's bot token stays sealed on the server and is never returned. MCP tokens go only to the AI client, and `/mcp` strips the Authorization header before the SDK sees the request. | `apps/server/src/better-auth.ts:40,103-107`, test `apps/server/src/google.test.ts:137-148` (asserts the access, refresh and ID tokens are null). `apps/server/src/slack/install.ts:13-21,49-58`. `apps/server/src/mcp/route.ts:41-51,119`, test `apps/server/src/mcp/route.test.ts:473`. |
| V10.1.2 | 2 | Partly | Google: Better Auth uses a random state, kept in the DB and in a signed cookie that must match, plus a 128-character PKCE verifier. The state is deleted after use. Slack: the state is HMAC-signed and bound to the user ID for 10 minutes, but it is stateless. It is not single-use and not tied to the browser session or to one transaction. | BA `state.mjs:58-80,121-141`. Tests `google.test.ts:193-207` (another browser is refused) and `google.test.ts:237-248` (a replayed state is refused). `apps/server/src/slack/install.ts:34-45`, `apps/server/src/slack/routes.ts:83-89`. |
| V10.2.1 | 2 | Met | Google uses both PKCE (S256) and a cookie-bound state. Slack's callback is accepted only with our signed state, and only from the signed-in user that state names. | Test `google.test.ts:126-135` (S256 and state on the authorize URL), `google.test.ts:193-207`. Test `apps/server/src/slack/routes.test.ts:135-150`. |
| V10.2.2 | 2 | Met | We talk to two authorization servers, Google and Slack. Each has its own redirect endpoint and its own state store and signing key, so a response from one cannot finish the other's flow. Both providers' endpoints are hard-coded. | `apps/server/src/app.ts:118` (`/callback/google`), `apps/server/src/slack/routes.ts:14` (`/api/slack/callback`), `apps/server/src/slack/install.ts:28` (purpose-specific HMAC key), `apps/server/src/slack/api.ts:11,64-69`. |
| V10.3.1 | 2 | Met | Access tokens are opaque references, looked up by hash, and `/mcp` is the only route that accepts them. Both the authorization request and the token request refuse any `resource` other than our `/mcp`. Our internal JWTs check `aud`. | `apps/server/src/tokens/tokens.ts:197-230` (`bearerOf` is used only in `mcp/route.ts:110`). `apps/server/src/oauth/grants.ts:77-78,102,248,304`, tests `oauth/route.test.ts:307-326,362-385,650-662`. `packages/tokens/src/index.ts:122`, test `packages/tokens/src/index.test.ts:90-94`. |
| V10.3.2 | 2 | Met | The caller is built from the token row: user, workspace, role and level. A token sees only the tools its level allows, and each writer checks the level again. Page access is also checked for that user. | `apps/server/src/mcp/route.ts:67-75`, `apps/server/src/mcp/tools.ts:162,229`, `apps/server/src/agent/tools.ts:86-105`. Tests `apps/server/src/mcp/route.test.ts:123,290,426`. |
| V10.3.3 | 2 | Met | The user is the token row's internal `user_id`, which is never reassigned. Membership is checked again on every call. | `apps/server/src/tokens/tokens.ts:221-235`, test `mcp/route.test.ts:219`. |
| V10.3.4 | 2 | N/A | The MCP resource has no requirement for authentication strength or recency, so there are no `acr`, `amr` or `auth_time` claims to check. | Not applicable. |
| V10.4.1 | 1 | Met | Each client's registered redirect URIs are compared as exact strings. The only exception is the RFC 8252 port variance for a loopback IP literal: path and query must still match, and `localhost` must match its port. | `apps/server/src/oauth/clients.ts:47-76`, `apps/server/src/oauth/grants.ts:84-88`. Tests `oauth/route.test.ts:296-305,589-601`, `oauth/clients.test.ts:44,85`. |
| V10.4.2 | 1 | Met | Code redemption locks the row (`FOR UPDATE`), marks the code used, and a second use revokes the connection it created. Concurrent redemptions produce at most one connection. | `apps/server/src/oauth/grants.ts:266-270,293`. Tests `oauth/route.test.ts:387-400,520-530`. |
| V10.4.3 | 1 | Met | Codes live for 60 seconds. | `apps/server/src/oauth/grants.ts:14,153,271`, test `oauth/route.test.ts:629-633`. |
| V10.4.4 | 1 | Partly | Only `authorization_code` and `refresh_token` exist; implicit, password and client_credentials are refused. But a client's registered `grant_types` is not stored, so a client that registered without `refresh_token` still receives refresh tokens. **M7 PR 6:** a spent code sent again ends the connection only with the right app and verifier. | `apps/server/src/oauth/route.ts:235-237`, `apps/server/src/oauth/clients.ts:246-249,260`, `apps/server/src/oauth/grants.ts:294`. Tests `oauth/route.test.ts:362-385,430`. |
| V10.4.5 | 1 | Partly | Refresh tokens rotate, and reuse revokes the whole connection. But a reuse within a 30-second grace window is treated as a retry and issues a new pair instead of revoking. Detection then happens only on a later use. | `apps/server/src/oauth/grants.ts:18,330-353`. Tests `oauth/route.test.ts:532-562,629-648`. |
| V10.4.6 | 2 | Met | `code_challenge` is required and must be S256, so `plain` is refused. The verifier is checked against the challenge at the token endpoint. | `apps/server/src/oauth/grants.ts:98-101,247,278`. Tests `oauth/route.test.ts:307-326` (plain and missing challenge), `oauth/route.test.ts:362-385` (wrong verifier), `oauth/route.test.ts:707`. |
| V10.4.7 | 2 | Met | Open registration checks redirect URIs (https, or http to loopback), accepts only public clients, and is rate-limited per address and in total. Every request still needs consent, and the consent screen marks self-registered and loopback clients "not verified" with a warning. | `apps/server/src/oauth/clients.ts:47-60,112-116,233-260`, `apps/server/src/oauth/route.ts:161-163`, `apps/web/src/oauth/ConsentPage.tsx:166-179`. Tests `oauth/route.test.ts:421,501`, `apps/web/src/oauth/ConsentPage.test.tsx:184`. |
| V10.4.8 | 2 | Met | Each refresh token lasts at most 30 days and never past the connection's fixed expiry (7 to 365 days, never unlimited). Rotation cannot extend that. | `apps/server/src/oauth/grants.ts:182,340`, `apps/server/src/oauth/grants.ts:144` (expiry choices), test `oauth/route.test.ts:650-662`. |
| V10.4.9 | 2 | Met | The Tokens screen lists each connected app. The person, or an owner or admin, can revoke it, which stops the access and refresh tokens at once. | `apps/server/src/tokens/route.ts:99-103`. Tests `oauth/route.test.ts:402-419`, `apps/web/src/ai/TokensScreen.test.tsx:257-270`. |
| V10.4.10 | 2 | N/A | As the AS we accept only public clients (`token_endpoint_auth_method` `none`; registrations or documents asking for anything else are refused). As a client we are confidential to Google and Slack and authenticate to them. | `apps/server/src/oauth/clients.ts:123-124,244-245`, test `oauth/route.test.ts:421`. Google: test `google.test.ts:145` (client_secret sent). Slack: `apps/server/src/slack/api.ts:68-69`. |
| V10.4.11 | 2 | Met | Scopes are limited to read, write and trash. The person picks a level no higher than the client asked for, and the server refuses a higher one. Trash must be asked for explicitly. | `apps/server/src/oauth/grants.ts:36-40,140-143`, `apps/web/src/oauth/ConsentPage.tsx:201-209`. Tests `oauth/route.test.ts:342-360,603-613`. |
| V10.5.1 | 2 | Met | Google sign-in uses only the authorization code flow. The ID token comes back on the TLS back channel for a PKCE-bound code, and the route that would accept a client-supplied ID token is not exposed. No nonce is sent, which this flow does not need. | `apps/server/src/app.ts:117,411-414`, test `google.test.ts:209-225`. BA `oauth2/callback.mjs:14-40`. |
| V10.5.2 | 2 | Met | The Google account is keyed by `sub`. Linking to an existing account by email happens only when both sides are verified. | BA-core `social-providers/google.mjs` (`accountSubject: profile.sub`), `apps/server/src/better-auth.ts:67-70`. Tests `google.test.ts:137-148` (accountId equals sub), `google.test.ts:184-191`. |
| V10.5.3 | 2 | Met | We read no AS metadata. The Google and Slack endpoints are hard-coded, so there is no metadata to impersonate. | BA-core `social-providers/google.mjs` (fixed endpoints and issuer list), `apps/server/src/slack/api.ts:11`. |
| V10.5.4 | 2 | Partly | In the redirect flow the Google ID token is only decoded, not checked for `aud`, `iss` or signature. It relies on having come directly from Google's token endpoint for our code. The `idToken` path that does verify `aud` is not exposed. | BA-core `social-providers/google.mjs:121` (`decodeJwt`), compared with `google.mjs:20-40`. |
| V10.5.5 | 2 | N/A | We do not implement OIDC back-channel logout as an RP. | Not applicable. |
| V10.6.1 | 2 | N/A | We are not an OpenID Provider. As an OAuth AS we offer only `response_type=code`; `token` is refused. | `apps/server/src/oauth/route.ts:102`, `apps/server/src/oauth/grants.ts:97`, test `oauth/route.test.ts:307-326`. |
| V10.6.2 | 2 | N/A | We are not an OpenID Provider and have no RP-initiated logout endpoint. | Not applicable. |
| V10.7.1 | 2 | Met | Every authorization request shows the consent screen, with no remembered consent. Approval requires a session, our own Origin and a JSON body, and the page cannot be framed. | `apps/server/src/oauth/route.ts:127-129,171-190`. Tests `oauth/route.test.ts:328-340`, `apps/web/e2e/mcp.spec.ts:170-172`. |
| V10.7.2 | 2 | Met | The screen shows the signed-in account and the app's claimed name with "not verified" where that applies. It also shows where the app's details came from, the redirect host (with a loopback warning), the workspace, the level and the lifetime. | `apps/web/src/oauth/ConsentPage.tsx:157-219`. Tests `ConsentPage.test.tsx:60,184,195`. |
| V10.7.3 | 2 | Partly | A connection can be reviewed and revoked on the Tokens screen, but its level or lifetime cannot be changed in place. The only way is to revoke and reconnect. | `apps/server/src/tokens/route.ts:38-103` (list and delete only), `TokensScreen.test.tsx:257-270`. |

### V11 Cryptography

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V11.3.1 | 1 | Met | Nothing we wrote uses ECB or RSA PKCS#1 v1.5. Secrets at rest are sealed with AES-256-GCM, and no asymmetric encryption appears in the code. | `apps/server/src/seal.ts:10-26`; repo-wide grep for `createCipheriv`, `publicEncrypt`, `RSA_PKCS1` finds only `seal.ts`. |
| V11.3.2 | 1 | Partly | The app's own encryption (Slack tokens, AI keys) is AES-256-GCM with AAD binding the row, and restic uses authenticated AES-CTR+Poly1305. The Postgres backups pgBackRest writes to the bucket use `aes-256-cbc`, which is unauthenticated. | `apps/server/src/seal.ts:12,20`, test `seal.test.ts:22,46`; gap `deploy/backup/backup-env.sh:37`, `docs/decisions/0093-backups.md` ("One BACKUP_PASSPHRASE"). |
| V11.4.1 | 1 | Met | Every hash, HMAC and signature in our code is SHA-256: tokens are HS256, unsubscribe and Slack state are HMAC-SHA256, token hashes and PKCE are SHA-256. Randomness comes from `crypto.randomBytes`. No MD5, SHA-1 or `Math.random` is used for security. Not verified: the KDF pgBackRest uses internally to turn the passphrase into a key. | `packages/tokens/src/index.ts:63,111-113`, `apps/server/src/unsubscribe.ts:18`, `apps/server/src/slack/install.ts:28`, `apps/server/src/tokens/tokens.ts:68`, `apps/server/src/oauth/grants.ts:240`; grep for `md5`, `sha1`, `Math.random` in `apps`/`packages` is empty. |

### V12 Secure Communication

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V12.1.1 | 1 | Met | Caddy terminates TLS with its defaults, TLS 1.2 minimum with 1.3 preferred, and the Caddyfile has no `tls` override that could weaken them. On Coolify, the platform's proxy terminates TLS. Nothing in CI tests the negotiated versions. | `deploy/staging/Caddyfile:12` (no `tls`/`protocols` directive), `deploy/coolify/README.md:9,19`. |
| V12.2.1 | 1 | Met | One https origin serves the app, API, page socket and PowerSync. Caddy redirects http to https automatically and sends HSTS, and production refuses an http `PUBLIC_URL`. Coolify relies on its proxy's https setting, which the README instructs. | `deploy/staging/Caddyfile:11-20`, `apps/server/src/config.ts:138` (test `config.test.ts`), `deploy/coolify/README.md:19-20`. |
| V12.2.2 | 1 | Met | The staging certificate comes from Let's Encrypt through Caddy's automatic HTTPS, and on Coolify from its proxy, also Let's Encrypt. A local-CA certificate is documented only for localhost testing. | `deploy/staging/README.md:29,113`, `deploy/coolify/README.md:19`. |

### V13 Configuration

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V13.4.1 | 1 | Met | `.git` is excluded from the Docker build context. The proxy image holds only the built `apps/web/dist` in `/srv`, so no VCS metadata reaches either image or the web root. | `.dockerignore:7`, `deploy/staging/Dockerfile:12,35`. |

### V14 Data Protection

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V14.2.1 | 1 | Met | Session cookies, sync tokens, link tokens for files (`Authorization`), search queries and API keys all travel in headers or bodies, and invite secrets in the URL fragment. Two exceptions: the email unsubscribe link carries a never-expiring signed token in `?t=`, which Fastify's default request log records with the URL. A read-only link's token is the `/s/<token>` path itself, by design as a capability URL. **M7 PR 6:** requests are logged by path only, so the unsubscribe token and Google's code and state no longer reach the log. | Good: `apps/server/src/admin/admin.ts:129` (`/invite#secret`), `apps/server/src/app.ts:476-487`, `apps/web/src/workspace/api.ts:292`. Gaps: `apps/server/src/unsubscribe.ts:24,34`, `apps/server/src/bin.ts:107` (`logger: true`), `apps/web/src/links/token.ts:10`. |
| V14.3.1 | 1 | Partly | On sign-out the app deletes the person's rows, page copies, recent pages and cached attachments, and the session ending sweeps other people's rows on next load. If the server can't be reached, sign-out throws before clearing, so the device keeps everything. A session that merely expires also keeps the person's rows until they or someone else signs in. No `Clear-Site-Data` header is sent. | `apps/web/src/workspace/Workspace.tsx:785-808` (throws at 791 unless 401), `:315-323`; tests `Workspace.writes.test.tsx:97,141`, `Workspace.search.test.tsx:125`, `Workspace.device.test.tsx:70` (only the account-deleted path clears despite failure). No `clear-site-data` anywhere in `apps/` or `deploy/`. |

### V15 Secure Coding and Architecture

| ID | Level | Status | Our answer | Evidence |
| --- | --- | --- | --- | --- |
| V15.1.1 | 1 | Met | No document sets remediation deadlines for vulnerable dependencies, or a cadence for updating them. The only automated feed is the weekly Better Auth advisory check, and the M7 plan says there is no general dependency scan. **M7 PR 6:** deadlines are set under "The scans" above. | `docs/decisions/0018-m2-dependencies-and-providers.md:83`, `tools/advisories/src/index.ts:1-6`, `docs/design/m7-beta.md:42`; no Dependabot/Renovate in `.github/`. |
| V15.2.1 | 1 | Met | Without documented time frames, this can't be judged. On 2026-12-17, `pnpm audit` found 11 advisories (2 critical, 9 moderate), all in test tooling. `vitest` and `tinypool` are among them, also pulled in as Better Auth's optional peer, so they show on `--prod` and ship in the app image, since the Dockerfile installs dev dependencies. No runtime library was flagged. **M7 PR 6:** OSV-Scanner runs on every pull request and weekly, Trivy weekly and whenever an image's inputs change; what remains is allowed with reasons and dates, and the app image no longer ships development dependencies. | `corepack pnpm audit` / `--prod` output (GHSA-82fw-gwwq-j7x9, GHSA-qxg6-89mg-rqv8, tinypool <2.1.2); `deploy/staging/Dockerfile:11-13,21-22`. |
| V15.3.1 | 1 | Met | Our own routes select and return explicit columns, as do PowerSync's streams. An upload returns only id, size, type and name. Better Auth responses are passed through unfiltered. `GET /api/auth/get-session` returns the session row's `token`, `ipAddress` and `userAgent`, and code sign-in returns `token`, none of which the client needs. **M7 PR 6b:** `get-session` is no longer forwarded, and code sign-in answers `{}`; what's left of Better Auth's answers is `{ success }`, Google's address, and redirects. Test: `sessions.test.ts`. | Good: `apps/server/src/attachments/attachments.ts:35,72`, `powersync/sync-config.yaml:111`. Gap: `apps/server/src/app.ts:114,376-391` forwards the body as is; Better Auth 1.7.29 `api/routes/session.mjs:225-229` and `@better-auth/core/dist/db/get-tables.mjs:105-131` (session `token` has no `returned: false`), `plugins/email-otp/routes.mjs:310`. |
