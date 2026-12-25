# 0150: The rest of the public site, and how it's served

- Status: accepted
- Date: 2026-12-24
- Evidence: `apps/web/site/`, `apps/web/src/site/`, `deploy/site/`, `apps/web/playwright.site.config.ts`
- Plan: [Production and the public site](../design/production-and-site.md), part C
- Follows: [0141](0141-public-home-page.md), the home page

## Context

The home page linked to the app for its prices, import check, terms and privacy notice, and nothing served it. The owner asked for the remaining pages and the setup, with nothing going live yet.

## Decision

**Seven addresses, one list.** `src/site/pages.tsx` names each page, its file, title and description. Each is written whole into its HTML by the build, with the same top and foot. No new package.

- **`/pricing`** is the app's calculator, in the site's look, under "The beta is free". A link's figures (`?members=25&seat=20`) fill it in once its script runs.
- **`/security` and `/help`** are new text, taken from the partner overview and the onboarding guide. A test compares Security's figures with the overview's, so one can't change without the other.
- **`/terms` and `/privacy`** are the files the app shows. The app keeps its pages, because people accept them there.
- **`/check/`** is the import check's own build, with a link home.
- **An address with no page** is a 404 that says so.

**Only what needs a script has one.** The home page and the calculator load it. The other four pages are text, and load none.

**It has a container of its own,** `deploy/site`: Caddy and the files. Not part of the app's stack, so either can be replaced or fail without the other, and it can sit on any server.

- **The policy is the import check's on every page:** no script can make a request, and nothing comes from another site.
- **Each page has one address.** `/pricing.html`, `/pricing/` and `www` lead to it.
- **HTTPS only is said for this name alone,** not the names under it, which other servers answer for.
- **Requests aren't logged by it.** There is no cookie and no analytics.

**"Sign in" can be left out.** `VITE_APP_URL=none` builds a site without it, which is what the container does until `APP_URL` is set: there is no app at `app.decklepad.com` yet.

**The app sends its old addresses on when it's told where the site is** (`PUBLIC_SITE_URL`): `/pricing` and `/check/`, as a temporary redirect, so emptying the setting undoes it. The check's other files stay, so a browser that kept the check for use offline doesn't lose it. A browser with the app's own offline copy goes on showing the app's `/pricing`.

**The browser tests run against Caddy with these settings,** not Vite's preview, so the redirects, the policy and the 404 tested are the ones deployed. They need Docker, which CI's other browser tests need too. The import check's own tests run against the site's copy as well.

## Not yet

- **It isn't up.** The name, the prices and the server are the owner's to settle ([deploy/site](../../deploy/site/README.md), "Before it goes up").
- **The import check keeps the app's look.** Its page is plain beside the others.

## Consequences

- Help describes the app's screens in words, and nothing checks that they still match. Read it when Settings changes.
- Security says where the data is. When production gets a server of its own, that page, the privacy notice and the overview change together.
