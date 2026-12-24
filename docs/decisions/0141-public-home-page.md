# 0141: The public home page, and a font under the Open Font License

- Status: accepted
- Date: 2026-12-24
- Evidence: `apps/web/site/`, `apps/web/src/site/`, `apps/web/playwright.site.config.ts`
- Plan: [Production and the public site](../design/production-and-site.md), part C

## Context

People who haven't been invited have no page that says what Decklepad is. The owner compared two drafts, one built around the price and one around the product, and chose the product's with the price slider from the other.

## Decision

**A build of its own, `dist-site`,** made by `pnpm --filter @workspace/web build:site`. The app's build and what its proxy serves don't hold it, and it holds none of the app. No new package.

- **The page is written into the HTML as it's built,** then taken over by its script. It reads in full without the script, and search engines see its words. The slider and the demonstration need the script.
- **It sends the import check's policy** (`src/check/csp.ts`): everything comes from its own origin, and no script can make a request. No cookies, storage, analytics or service worker.
- **Prices and limits come from `@workspace/schema/plans`,** and the slider's sums from the pricing calculator, so the page can't disagree with what the server enforces.
- **The chat demonstration is ours, and says so.** It is sample text; no model answers.
- **The pictures are real screenshots** of the app holding a made-up agency's work. The chat answer in them was written by us, as in the demonstration.
- **It says who makes it.** Decklepad is a Casazium product ([0091](0091-product-name.md)): the page says so at the top and in the footer, and links to casazium.com. It keeps its own look.
- **It says the beta is free,** as the beta terms do, and that the prices are those planned for after it.
- **It doesn't say the price never changes.** It steps at 4, 11 and 101 members, as the slider shows; Team is given as "up to about 100", its fair use ([0088](0088-plans-and-limits.md)).
- **An export isn't said to hold everything.** It leaves out page history and other people's Private pages ([0116](0116-workspace-export-format.md)), so the page names what comes back.
- **`VITE_APP_URL` is where "Sign in" goes,** production's address by default. Anything but an address alone fails the build.

**The font is Figtree, under the SIL Open Font License 1.1,** which is outside the license allowlist.

- The product owner approved OFL-1.1 on 2026-12-24, **for font files only**. Code and packages under it stay denied, and each further font needs a decision record of its own.
- The file is `fonts/webfonts/Figtree[wght].woff2`, unmodified, from `https://github.com/erikdkennedy/figtree` at commit `032dfa7fe219ef3a02890d6d3add84eacc9aebfe`. The license declares no Reserved Font Name.
- The license asks that its text go with each copy, so `OFL.txt` is served beside the font. The font may not be sold by itself.
- It is served from our own origin, so no visitor's browser asks a font service for it. Only the site uses it; the app keeps the device's font.

| File | SHA-256 |
| --- | --- |
| `figtree.woff2` | `6b96ce6d4783658f09e2b92d468da8e542d57aa6e4bc461ab2e7ae71565fdc64` |
| `OFL.txt` | `140d37233e7f3ce7313798befa9600893bcceaf41a55fa0fa5ad52f7f657a268` |

## Not yet

- **Nothing serves it.** The name and the prices are to be settled first (the plan's question 3, and the pricing page still calls the prices proposals), and its Caddy settings and addresses come with that work.
- **`/security` and `/help`,** and moving `/pricing`, `/check/` and the legal pages. Until then the page links to the app's.

## Consequences

- The pictures go stale as the app changes, and nothing checks them: they are to be looked at before each launch or redesign.
- The page's script is React, about 72 kB compressed, for a slider and a button. The page doesn't wait for it.
