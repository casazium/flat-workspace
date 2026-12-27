# The public site

`decklepad.com`: the home page, pricing, the import check, security, help, moving from Obsidian, the terms and the privacy notice ([decision 0150](../../docs/decisions/0150-the-public-site.md)). It is one small container of static files. It holds none of the app, no secret and nobody's data, so it can share a server with staging or production.

Here `example.com` stands for the site's address.

## Before it goes up

- **The name is settled:** the site is what makes it public. For `decklepad.com` it was, on 2026-12-24 ([0150](../../docs/decisions/0150-the-public-site.md), "Launch").
- **The prices on `/pricing` are ones you'd stand behind.** The page says they're planned for after the beta. They come from `packages/schema/src/plans.ts`.
- **The pictures on the home page still look like the app.**

## Put it up on Coolify

1. **DNS:** point `example.com` and `www.example.com` at the server. On Cloudflare, **DNS only**. Leave the records for mail (MX, SPF, DKIM, DMARC) as they are.
2. **A new resource** from the GitHub repository, apart from the app's:
   - Build pack: **Docker Compose**.
   - **Base Directory:** `/`
   - **Docker Compose Location:** `/deploy/site/docker-compose.yml`
3. **Domains:** attach both `https://example.com:80` and `https://www.example.com:80` to the **site** service. If Coolify offers to redirect between the two, leave that off: the site does it.
4. **Environment variables:**

   | Setting | Value |
   | --- | --- |
   | `SITE_HOST` | `example.com`, without `https://`. Every other name attached to the site leads there |
   | `APP_URL` | The app people sign in to, such as `https://app.example.com`. Leave it empty until there is one: the site then has no "Sign in". It's built into the pages, so redeploy after changing it |

5. **Deploy.** Leave automatic deployment on if you want a merged change to show at once, or off to choose when.

## Check it

1. Open the site on a computer and a phone. Follow each link in the footer.
2. Open `www.example.com/help`: it should end up at `example.com/help`.
3. Open `example.com/nothing-here`: it should say **There's no page here**.
4. Run the site's browser tests against it, the import check's included. They upload nothing, and take about a minute: `SITE_URL=https://example.com pnpm --filter @workspace/web e2e:site`.

## Send the old addresses on

The app still has its own copies of `/pricing` and `/check/`. Once the site is up, set `PUBLIC_SITE_URL` to `https://example.com` on the app's resource and redeploy it: both then lead to the site. Empty it to bring them back. It must be the site's https address alone, without a slash at its end, and never the app's own, which would send people round in a circle.

The app keeps its own `/terms` and `/privacy`, because people accept them there. Both are the same files.

## If something is wrong

In Coolify, redeploy the version before. Nothing is kept here, so nothing can be lost. Browsers remember for a year that this address is HTTPS only, so it can't go back to plain HTTP. The names under it aren't covered.
