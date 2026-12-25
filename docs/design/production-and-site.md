# Production at app.decklepad.com, and a public site

- Status: part A built ([0137](../decisions/0137-production-and-releases.md)); part C's home page built ([0141](../decisions/0141-public-home-page.md)), not yet served anywhere; part B and the rest of part C proposed
- Date: 2026-12-24
- Follows: [0015](../decisions/0015-staging-host.md) ("Production hosting is a separate decision"), [0091](../decisions/0091-product-name.md) ("Moving the app to decklepad.com is separate work"), [the import check](import-check.md) (it moves "to the marketing domain")

## Goal

The first real team works on a production copy of the app that a staging mistake can't touch, at an address that never has to change. People who haven't been invited find a public site that says what Decklepad is.

Done when:
- the app runs at `app.decklepad.com` on its own server, and has been restored once from its own backup;
- staging holds only test data, and says so on screen;
- a release reaches production only when we choose it;
- `decklepad.com` serves the public site.

## Addresses

| Address | Serves | Server |
| --- | --- | --- |
| `app.decklepad.com` | The app, its API, sync, shared links (`/s/`) and `/mcp`, all on one origin as now | Production |
| `staging.decklepad.com` | The same, for testing | Staging, as now |
| `decklepad.com` | The public site | Either: static files only |
| `www.decklepad.com` | A redirect to `decklepad.com` | With the site |

**Why the app isn't at `decklepad.com`:**
- `/` is the workspace, and its service worker answers for the whole origin. A home page there would clash with both.
- The app's server tells browsers that every name under its own is HTTPS-only for a year ([0111](../decisions/0111-smaller-surfaces.md)), so the README already asks for a name of its own.
- The site can be changed, or go down, without the app noticing.

**Why nothing else is split off:** the app allows connections to its own origin only, and its cookies belong to one host. A separate API address would undo both for no gain.

## Decisions needed

| # | Question | Recommendation |
| --- | --- | --- |
| 1 | Does anyone have work on staging they want to keep? | **Answered 2026-12-24: no.** Production starts empty |
| 2 | A second server for production? It is a new monthly cost | Yes, before the first real team. At least staging's size (2 vCPU, 6 GB); 8 GB is safer, since Coolify builds the images on it |
| 3 | The name on a public page before trademark clearance? 0091 says clearance is pending, and [the week-2 replan](replan-week-2.md) wants it before landing pages | The owner's call. The app can go live for invited teams first; only part C waits for this |
| 4 | Payments at launch? | Off. The beta terms say there are no fees, and live billing needs new terms and an answer on sales tax |
| 5 | Who can make workspaces? Joining is by invite, but anyone in a workspace can make more and invite people to them ([0129](../decisions/0129-people-make-workspaces.md)) | `NEW_WORKSPACES=off` at first, so only teams we invite are on it; on again when that isn't needed |
| 6 | Same hosting company and country? The privacy notice names both | Yes: then the notice stays true |

## Part A: make the code ready (one pull request)

1. **The app is never indexed.** Caddy sends `X-Robots-Tag: noindex` for every page of the app, on both servers. It isn't blocked in `robots.txt`, or crawlers would never read the header.
2. **Staging says it's staging.** A new setting, `ENVIRONMENT_NOTICE`, shows a short line in the app and on the sign-in screen, such as "Staging: test data only". Empty in production. The web app is static files, so it's a build argument, as `CONTACT_EMAIL` is, listed in both compose files.
3. **Releases are chosen.** Production follows a `production` branch, protected as `main` is ([0106](../decisions/0106-branch-protection-and-ci-on-every-pr.md)), with Coolify's automatic deploy off. Staging keeps following `main`.
   - **A release is a pull request** into `production`, so every check runs on it: CI doesn't run on `main` after a merge.
   - **Normally** it brings a commit of `main` that staging has run for at least a day.
   - **Urgent fixes** go through a pull request and CI as always, then staging, without waiting out the day.
   - Coolify builds the images again for production, so its system packages can be newer than those staging ran.
4. **A production guide,** `deploy/production.md`: the settings below, how to release, and what to do when a release is bad.
   - The usual answer is a fix, or undoing the change in a new commit.
   - After a migration, older code won't start: it refuses a database with a migration it doesn't know.
   - After a release that adds to the document format, undoing it can damage pages that already use the addition, so such changes keep to two releases.
   - A restore is the last resort, since it loses what was written since.
5. **Demo pages stop saying "This is a staging copy",** so they can be used in production too.
6. **`/sync` gets a health check** an outside service can ask, since `/api/health` answers for the server and database only.
7. **A decision record** for hosting and releases.

**Tests:** the header on `/`, `/p/…` and `/check/`, and the stricter one `/s/…` already sends kept; the notice shown, absent when empty, and with long or unusual text, shown as text and never as HTML; the `/sync` check when the service and its database are up and down.

## Part B: set up production

"Owner" steps need an account or a secret, so they can't be done by Claude.

| # | Step | Who |
| --- | --- | --- |
| 1 | Get the server, and add it to Coolify as a second server | Owner |
| 2 | Point `app.decklepad.com` at it, **DNS only** in Cloudflare | Owner |
| 3 | Make the resource from `deploy/coolify/docker-compose.yml` on the `production` branch, with `PUBLIC_URL=https://app.decklepad.com` | Owner, from the guide |
| 4 | Make a new backup bucket, with its own keys and passphrase, and run `bucket-check.sh` | Owner |
| 5 | Set up the outside services (next table) | Owner |
| 6 | Deploy, then work through the checks in [deploy/coolify](../../deploy/coolify/README.md) and [sign-in.md](../../deploy/sign-in.md) | Both |
| 7 | Restore it from its own backup, by [restore.md](../../deploy/restore.md), before anyone is invited | Both |
| 8 | Have a free service ask `/api/health`, `/powersync/probes/liveness` and the new `/sync` check every few minutes, and email when one fails | Owner |
| 9 | Correct the privacy notice: how long Postmark keeps email, and the hosting row if question 6 is answered differently. A new provider is announced to owners first | Claude writes, owner approves |
| 10 | Correct the demo script that names the staging address | Claude |
| 11 | Invite the first team | Owner |

**Every secret is new.** Coolify makes the passwords and token secrets. Nothing is copied from staging.

| Service | What production needs |
| --- | --- |
| Postmark | Its own server and token, the 7-day retention add-on that [0018](../decisions/0018-m2-dependencies-and-providers.md) asks of production (a cost), a `notifications` stream, and an approved account. The sending domain already verified can stay. Leave the domain's existing mail records alone: support@ depends on them |
| Google | Its own project and client, published, with `https://app.decklepad.com/api/auth/callback/google` |
| Slack | Its own app, with `https://app.decklepad.com/api/slack/callback`. It can wait |
| AI | Its own `AI_ANTHROPIC_KEY`, a new `AI_KEY_KEY`, and spending caps |
| Stripe | Nothing yet: with no key, billing is off |
| Addresses | `MAIL_FROM`, `SECURITY_CONTACT`, `CONTACT_EMAIL` (the import check's), and `BACKUP_ALERT_EMAIL`: when that one is empty, nobody is told that backups fail |
| Access | `NEW_WORKSPACES`, by question 5 |

`AI_KEY_KEY`, `SLACK_TOKEN_KEY` and the backup passphrase go in the owner's password manager. Without them, saved keys and backups can't be read again.

## Nothing is moved from staging

Production starts empty, and staging stays a test copy. If a team later has work there worth keeping, write that plan first:
- an export leaves out page history, the trash, settings and other people's Private pages;
- a restore of staging's database must not follow `restore.md` as written, or production would write into staging's backup bucket.

## Part C: the public site (one or two pull requests)

**Built, not up:** every page below, and the settings that serve them ([0150](../decisions/0150-the-public-site.md); [deploy/site](../../deploy/site/README.md)). What is left is the owner's: question 3, a place to run it, and DNS.

A static build beside the app's, in `apps/web`, as the import check is now. It reuses the pricing page and legal texts, needs no new dependency, and deploys as its own Coolify resource. No cookies, analytics or outside scripts.

| Page | Contents |
| --- | --- |
| `/` | **Built ([0141](../decisions/0141-public-home-page.md)).** The product in real screenshots, chat's proposal to try, a price slider, the plans, "Request access" (an email link) and "Sign in" (to the app) |
| `/pricing` | The app's calculator. It says the beta is free and these are the prices planned for after it |
| `/check/` | The import check, with the same strict policy and nothing uploaded |
| `/security` | From the partner security overview |
| `/help` | From the partner onboarding guide: only the parts a team needs |
| `/terms`, `/privacy` | The same files the app shows. The app keeps showing them, since people accept them there |

- **After the move,** the app's `/pricing` and `/check/` redirect to the site.
- **HTTPS-only** is sent for `decklepad.com` alone at first, without the names under it: other services may be added there.
- **Words are ours,** and the first version names no other product.
- **Until question 3 is settled,** `decklepad.com` can redirect to the app.

**Tests:** each page opens at desktop and phone sizes without the app's code or any request to another site; every link works; the terms and privacy text match the app's; the import check's own browser tests run against the site; `www` and the old addresses redirect.

## Order

1. Answer the questions still open.
2. Part A. Meanwhile, the owner gets the server and asks for Postmark's approval, the one step that means waiting for someone else.
3. Part B, up to the restore.
4. The first team.
5. Part C, once question 3 is answered. It can also run beside part B.

Don't reset staging before the iPhone's 8-day storage check there on 26 December.

## Risks

- **The first restore fails.** That is why it comes before the first invite.
- **A setting is copied from staging,** and test and real mail or data mix. The backup bucket is the worst case. The guide lists each setting to check.
- **A migration takes long on real data.** Not measured yet. Staging runs it first, but holds less.
- **One server.** If it fails, the app is down until a restore. The first drill took about 3½ minutes of restoring, on a small database, after the new server was ready.
