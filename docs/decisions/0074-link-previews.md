# 0074: Link previews

- Status: accepted
- Date: 2026-12-13
- Evidence: `apps/server/src/previews/` (`address.ts`, `fetch.ts`, `title.ts`, `route.ts`); `packages/db/migrations/0028_link_previews.sql`; `apps/server/src/config.ts` (`LINK_PREVIEWS`); `packages/editor/src/tiptap/link-previews.ts`, `refviews.ts`, `slash.ts`; `apps/web/src/workspace/LinkOffer.tsx`, `PageEditor.tsx`, `Workspace.tsx`, `api.ts`; `apps/web/e2e/link-previews.spec.ts`
- Plan: [M1b](../design/m1b-workspace.md), PR 3 of 5

## Context

The plan's "Link previews" section says what a card shows and how the fetcher is held to public machines. This record keeps what building it decided where the plan left a choice.

## Decision: the fetcher

- **No new dependency.** Node's `http`, `https`, `dns/promises` (a `Resolver` of our own with `timeout` and one try) and `net.BlockList`; `zlib` for gzip, deflate and Brotli. `parse5` 8.1.1, already the importer's HTML parser ([decision 0008](0008-import-parsers.md), MIT), is now also a dependency of `apps/server` at the same version.
- **Addresses** (`address.ts`). IPv4 is refused in 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.0.2/24, 192.31.196/24, 192.52.193/24, 192.88.99/24, 192.168/16, 192.175.48/24, 198.18/15, 198.51.100/24, 203.0.113/24, 224/4 and 240/4. IPv6 is allowed only in 2000::/3, and in that, not 2001::/23 (Teredo and the IETF's protocol blocks), 2001:db8::/32, 2002::/16 (6to4) or 3fff::/20 (documentation). So every form that wraps IPv4 (`::ffff:`, `64:ff9b::`, `::a.b.c.d`) and every local IPv6 range is outside what's allowed, whatever it wraps. Node's URL parser turns `127.1`, `0x7f000001`, `2130706433` and octal into dotted form first, and they are checked as that.
- **Which addresses.** `http` and `https` only, on ports 80 and 443 only; no user name or password; at most 2,048 characters (the route refuses longer, and a `pageId` over 200).
- **Names.** At least one dot, and no empty label (so `localhost..` isn't read as the name `localhost.`); not `localhost`; not ending in `.internal`, `.local`, `.localhost`, `.home.arpa`, `.lan`, `.intranet`, `.corp` or `.private`; not our own site (`PUBLIC_URL`'s host) or a name under it (an address written as numbers is held by the address rules instead). A name passes these and is then looked up: the list only saves a lookup, and the addresses are what hold the line.
- **The address checked is the one connected to.** Names are looked up with `Resolver.resolve4` and `resolve6`, so the host's `/etc/hosts` is never read. All A and AAAA answers are checked and any refused one refuses the name, so a name can't hide one private answer among public ones. The connection goes to the first IPv4 answer, else the first answer. The request is made to the name, with a `lookup` that hands Node the checked address and nothing else, so TLS still checks the certificate against the name. Each request has its own agent with no keep-alive, so no connection is ever shared or reused, and no proxy is read from the environment.
- **Redirects** (301, 302, 303, 307, 308; at most 3) go back through the address check and a fresh lookup.
- **Limits.** One clock for the whole fetch, lookups included: whatever is left of the answer's 5 seconds. 512 KB counted after decompression, so a small compressed bomb stops at 512 KB; any `content-encoding` but gzip (or `x-gzip`), deflate, br, `identity` or none is refused. `text/html` or `application/xhtml+xml` only. 5 at once per server; a sixth isn't queued, and gets no title at 5 seconds, like any failure.
- **What's sent.** A user agent that says what it is (`LinkTitle/1.0; reads the page title only`), `accept`, `accept-encoding` and `connection: close`. No cookies (none are kept), no referrer, nothing naming the person, page or workspace.
- **The title.** The first non-empty `og:title`, else the first `<title>` in the HTML namespace (not one inside SVG). The page's charset from the header or a `<meta>` in its first 1,024 bytes, else UTF-8. Control characters, text-direction marks and letters that only show as blank space (Hangul fillers, the blank braille pattern) become spaces; other invisible characters go (format characters such as soft hyphens, zero-width spaces and the tag characters that can hide text, private-use characters and noncharacters), keeping the joiner inside emoji; a title with nothing visible left is no title. Spaces are collapsed, and it's cut to at most 200 code points between grapheme clusters, so an emoji or an accented letter is never split. The page is walked with a list rather than recursion, so deep nesting can't drop the title.

## Decision: the route

- `POST /api/link-preview` with `{ pageId, url }` in the body, never the address bar. Only for someone who can edit the page (403 for a reader, 404 when they can't see it), as the plan says.
- **30 an hour per person, counted in the database** (`app.link_preview_request`, migration 0028) under an advisory lock per person, so it holds across servers and two tabs can't both take the thirtieth. A request counts before it's fetched, failures included. Rows older than an hour are deleted by the next counted request, anyone's, so the table holds about an hour of requests, plus those from before a quiet spell until someone asks again.
- **Every answer that reaches the fetcher takes the same time.** (Refusals before it, for access, the limit or previews being off, come back at once with their own status: they depend on the person and the page, not the address.) A title comes back when it's found; no title, for any reason (a refused address, a lookup that failed, a timeout, a page without one, the server busy), comes back as `{ title: null }` at 5 seconds from the request. So the answer can't tell a closed port from a refused address, which is what mapping a network would need. Errors go to the log by reason only, never with the address.
- `LINK_PREVIEWS=off` answers 404 and fetches nothing; on is the default (the plan's question 8). The deploy files pass it through.

## Decision: the card

- **The title is written by the editor of the person who asked,** found by the card's block id once the answer comes, and only if the card still has the same address and no title. It goes in with `addToHistory: false`, so one undo takes the card away whole, and nothing fills in a card someone changed meanwhile.
- **A pasted lone `http(s)` address is a link,** as before this PR; where it's the whole paragraph, the app offers "Show as card" beside it, and Ctrl+Enter or Cmd+Enter takes it; a screen reader is told both. The offer goes on the next key (a modifier alone isn't one) or when the editor loses focus. Other changes move it with the text: a new page's first paragraph gets its block id just after the paste, and a collaborator may edit meanwhile. It's checked again when taken, and refused if the paragraph no longer holds the link alone or the page has turned read-only. Pasted files are still the attachments' to upload.
- **"Get title"** shows on a card without a title only where the editor can ask: on a page this person can edit (not a link's viewer, not a read-only guest). So a card made offline, or one whose page had no title, can ask again. The app gives every workspace page the means to ask and lets the editor's editability decide, so a change of someone's access never mounts the page's editor again; a link's viewer has no means to ask at all. It says "Getting title…" while it asks, and "No title found. Try again" after; a click while the card's first ask is still out waits for that answer rather than asking again.
- **Imports never ask.** Only the "/" menu, the paste offer and the button do.
- **Nothing is fetched when a page is read.** The title is in the page's document, so link viewers, history and offline copies all show it.

## Consequences

- The linked site sees our server's address, when someone makes the card, and nothing about who. The security page says so, and that a one-time link pasted as a card may be used up by our fetch.
- A link that only works inside someone's network (an intranet page) never gets a title. That is the point.
- The e2e test can't reach an outside site, so it checks the flow with a name that never resolves; the fetcher's own tests use a local server with test rules that allow 127.0.0.1, and every hostile address is in `address.test.ts`.
- When the server has previews turned off, "Get title" still shows and finds nothing; a later PR could tell the app the setting.
