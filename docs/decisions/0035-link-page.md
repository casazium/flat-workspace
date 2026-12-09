# 0035: The public page of a read-only link, and making links in the share dialog

- Status: accepted
- Date: 2026-12-09
- Evidence: `apps/web/src/links/` (`LinkPage.tsx`, `LinkSection.tsx`, `session.ts`, `token.ts`), `apps/web/src/rows/writes.ts` (`linkWrites`), `apps/web/src/rows/queries.ts` (`LINKS_SQL`), `apps/web/src/rows/schema.ts` (`WRITE_ONLY`), `apps/web/src/App.tsx`, `apps/web/src/main.tsx`, `apps/web/index.html`, `deploy/staging/Caddyfile` (M2 PR 12c)

## Context

12a made links rows that devices write ([decision 0033](0033-links-as-rows.md)) and 12b let a link's token open its page through `apps/sync` ([decision 0034](0034-link-viewing.md)). Nobody could yet make a link from the app or open one in a browser.

## Decision

1. **The public page is `/s/<token>`, served from the app's `index.html`.** It posts the token to `POST /api/links/open` with no cookies, then opens the page through `apps/sync` with the sync token it gets back, reusing the page editor view only. It never opens the workspace's services: no PowerSync, no IndexedDB copy, no session check, and the offline shell's service worker isn't registered from it. A path whose token isn't 43 base64url characters is "Page not found".
2. **Sync tokens are reused until a minute before they lapse,** then traded again; an unreadable expiry counts as lapsed. A link that stops working gives an empty token, which `apps/sync` refuses, so the page stops after the editor's three reopens instead of retrying for ever.
3. **The page says what happened in words for someone without an account:** "View only. Anyone with this link can read this page.", "This link doesn't work…" when the link or its page is gone (including when `apps/sync` closes the linked page), and a "Try again" button when the server can't be reached. Pages linked from the shared page open in place with a way back; one outside the link says it doesn't open.
4. **Caddy sets the page's headers for `/s/*`**, and Coolify runs the same Caddyfile: `X-Robots-Tag: noindex, nofollow, noarchive`, `Cache-Control: no-store`, the site's `Referrer-Policy: no-referrer`, and a content security policy without `'wasm-unsafe-eval'` (the page compiles no WebAssembly) and with `frame-ancestors 'none'`, `base-uri 'none'`, `form-action 'none'` and `object-src 'none'`. `index.html` carries generic Open Graph tags and a no-referrer `<meta>`, so a chat app's preview shows nothing of the page.
5. **The token is made on the device and its hash written to a write-only column.** The device's `page_link` table has `token_hash`, which the sync config never sends back (`WRITE_ONLY` in `schema.ts`; a test checks it stays out of the streams). It goes up with the link's PUT and is null once the server's copy arrives. The token itself is never stored: it is in the URL shown once.
6. **The share dialog's link section** lists the page's live links with who made them, when, and when each was last opened, and the links of pages above it. "Make a link" makes one; once there are links, "Replace link" revokes the page's own links and makes one in a single transaction. Each link can be revoked. The URL of a new link is shown with a Copy button until the dialog closes, and never again. With links off in the workspace the section says so and offers nothing to make. A link whose maker left or became a guest says it doesn't open (`packages/access` refuses it).

## Consequences

- Page links inside a shared page read "Page unavailable": the public page has no page titles. Clicking one opens it when it is under the linked page. Showing titles would need the server to send the titles of the pages under a link; not done here.
- Someone opening a link in a browser where they are signed in sends no cookie with it, and the page touches nothing of their workspace's local data.
- The app's whole bundle loads on the public page, PowerSync's code included, but none of it runs.
- 12d adds the workspace's list of links, the switch, and the members screen's choice to keep a removed person's links.
