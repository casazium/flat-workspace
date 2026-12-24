# MVP Proposal v3: A Flat-Priced Team Workspace (Claude Code Handoff)

Nov 22, 2026 · @Bob

## What changed in v3: no Notion technology in the product

v3 adds a founding rule: **the product uses no Notion technology.** That means no Notion API, SDK or integration; no code that handles Notion's export format; no Notion workspaces, templates, icons, help text or UI copy in our code, tests or designs; no formula language derived from Notion's; and no Notion name or marks in the product itself. Marketing may compare us with Notion by name. The market research about Notion stays in this document because it explains the opportunity, but nothing we build depends on it. Content a team brings from any tool as Markdown, CSV or HTML is fine to import: it is the team's own data in open formats, read by our generic code.

| Area | v2 | v3 |
| --- | --- | --- |
| Import | Notion API first, Notion export ZIP as the fallback | Generic importers for open formats only: Markdown (CommonMark and GFM), CSV and HTML, from any source |
| Formula language | Translated from Notion's published function tables | Our own spreadsheet-style language based on the OASIS OpenFormula standard |
| Wedge 2 | Lossless Notion migration with a published fidelity score | Open formats in and out, with a per-format fidelity score and hands-on onboarding for design partners |
| Lead magnet | Notion migration report through OAuth | Flat-price calculator and an import check for any Markdown, CSV or HTML export |
| Test fixtures | `/fixtures/notion`, including partner Notion exports | `/fixtures/open-formats`, written in-house |
| Week-0 legal | Counsel on Notion's Developer Terms | Counsel on the clean-room policy and our trademark search; Notion's terms no longer apply to us |
| Build plan | M4 Notion import, weeks 4–13 | M4 Open-format import, weeks 4–11 |
| Architecture | Notion API among the external services | Removed |

**Clean-room policy.** It applies to every person on the team, and to Claude Code through CLAUDE.md:

- Don't copy, decompile or consult Notion's code, API, file formats, assets, templates, docs or UI copy while building.
- Design from our own specs and from conventions shared across many tools (Markdown, slash menus, kanban boards, spreadsheet formulas), not from Notion screenshots.
- Test fixtures are written by us. Partner files are used only during their own import and are never committed.
- Marketing may compare us with Notion by name, using accurate figures with the date they were checked, and without Notion's logo or visual style. The product's own UI and copy don't name Notion.
- A CI check fails the build on Notion packages or API domains anywhere, and on Notion's name in product code (apps and packages), but not in `/docs/research`.

## What changed from v1

v2 keeps v1's thesis but changes the architecture, the import source, the pricing and the schedule. Every figure in v1 was checked against primary sources on 2026-11-22. Figures that couldn't be confirmed are marked as estimates or removed.

| Area | v1 | v2 | Why |
| --- | --- | --- | --- |
| Database sync | One Yjs document per row | Relational sync engine (Zero or PowerSync) for rows; Yjs only for page bodies | Yjs can't partly load a document; thousands of row documents don't scale |
| Import source | Export ZIP first, API later | API first, ZIP as the fallback | The export flattens formulas and keeps one view per database; the API returns formula expressions, relations and views (Views API, March 2026) |
| Offline | Full offline editing in the MVP | Cached instant-open plus queued edits; whole-workspace offline after the beta | Permission revocation and iOS storage rules make full offline costly; it doesn't test the hypothesis |
| Performance target | p95 open under 150 ms | First paint under 150 ms; interactive under 400 ms | At 5,000 blocks the editor DOM is the limit, not storage |
| Pricing | Free / $79 / $199 | Free / Starter $39 (up to 10) / Team $99 / Business $249 | v1's Team cost more than Notion Plus below 8 members |
| AI default | Bring your own key | Managed AI at cost; own key optional | Target buyers mostly don't hold API keys |
| Target team size | 5 to 50 | 10 to 50 | Flat pricing saves little below about 8 members |
| Scope added | none | Notifications inbox with email and Slack, embeds as link cards, starter templates, guest rules | Their absence blocks migration |
| Schedule | 16 weeks, 3 to 4 engineers | 20 weeks, 4 engineers; beta at week 14 | Added scope plus a realistic sync and import estimate |
| Go-to-market | Partners assumed | Recruiting from week 0; free migration report from week 6 | Partners are on the critical path |
| Licenses | From memory | Verified; SeaweedFS replaces MinIO; TipTap Pro features built in-house | MinIO and Garage are AGPL; TipTap comments and history are paid |

**Corrections to v1's facts**

- Notion Business is $20 per member billed yearly and **$24** billed monthly, not $10–20.
- Custom Agents launched in beta in February 2026. Credit billing began on 2026-05-04.
- "\~4M paying customers" traces back to 2021 and has been dropped.
- Obsidian's About page lists **7 people**, not 18, and its \~$25M ARR is an unverified estimate.
- Notion shipped offline mode in December 2025. It is app-only and caches 50 database rows.
- Notion already offers free guests and a hosted MCP server. Neither is a wedge on its own.

## Executive summary

Build a block-based team workspace for teams of 10 to 50 people. It competes on a flat bill and open formats, not on feature count, and it uses no Notion technology.

**The case.** Notion's 2026 changes make the bill grow faster than headcount:

- Business costs $20–24 per member and is the only plan with full AI.
- Agents are billed at $10 per 1,000 credits.
- Free workspaces with two or more members are capped at 1,000 blocks.

At 25 members, Notion Business costs $500 a month; our proposed Team plan costs $99.

**The product.** Four wedges, in order:

1. One flat price per workspace with unlimited members
2. Open formats in and out: Markdown, CSV and HTML import from any source, with a published fidelity score
3. AI at cost, with your own key or a local model as an option, and MCP on every plan
4. Fast cached, offline-tolerant editing

The MVP takes about **20 weeks for 4 engineers** working with Claude Code. It reaches a private beta at week 14 and asks one question: will a 10-to-50-person team on a per-seat tool switch when the bill is flat and its content comes in through open formats?

**MVP targets (confirm with design partners)**

| Target | Measure | By |
| --- | --- | --- |
| Design partners | 10 signed by week 4; 20 moved over by week 20 | Week 20 |
| Retention | At least 60% of partner workspaces active at day 30 | Week 20 |
| Import fidelity | Every CommonMark and GFM construct mapped; CSV column types inferred correctly in 95% of test files; nothing dropped silently | Week 11 |
| Speed | First paint from cache under 150 ms on a 5,000-block page; interactive under 400 ms; 10,000-row table filters and sorts under 200 ms | Week 12 |
| Licensing | Every dependency on the allowlist, enforced in CI | Every build |
| Clean room | No Notion packages or API calls anywhere, and no Notion names in product code; names are allowed in marketing and `/docs/research`, enforced in CI | Every build |

**Gating risks.**

- Without a direct importer, moving may be too much work for teams. The import check (week 6) and onboarding help for design partners test this early.
- Design-partner recruiting starts on day one.

## Market analysis

Notion's 2026 moves widen both pricing wedges.

- Business costs $20 to $24 per member per month.
- Full AI is limited to Business and Enterprise.
- Agents are metered through credits.
- Free workspaces with two or more members are capped at 1,000 blocks in total.

A small team cannot stay on Notion's Free plan, and every hire raises the bill.

**Size and momentum** (Notion is private, so treat revenue as estimates)

- [Sacra estimates $865M ARR](https://sacra.com/research/notion-at-865m-year-growing-82-yoy/) in July 2026, up from about $610M at the end of 2025. Notion itself told [Fortune](https://fortune.com/2026/06/12/it-isnt-our-goal-for-design-to-be-distinctive-says-notion-design-head-randy-hunt-on-prioritizing-quality-over-novelty-when-building-ai-apps/) it had over $500M in annual revenue in 2025.
- Notion [passed 100M users](https://www.notion.com/blog/100-million-of-you) in 2024; that counts sign-ups, not active users. The v1 figure of "\~4M paying customers" traces back to 2021 reporting and has been dropped.
- An $11B valuation came from a $270M employee tender in January 2026 (Sacra, Fortune).
- Notion shut down Notion Mail on 2026-09-22 ([9to5Mac](https://9to5mac.com/2026/06/25/notion-shutting-down-its-ai-powered-email-client-including-mac-and-ios-apps/)). Sacra reads this as a move away from standalone apps toward agents.

**Where Notion earns its money, and where it is exposed** (prices from [notion.com/pricing](https://www.notion.com/pricing), checked 2026-11-22)

| Revenue lever | How Notion earns it | Where it is exposed | Our counter |
| --- | --- | --- | --- |
| Per-seat plans | Plus $10 a year / $12 a month per member; Business $20 / $24 | Cost grows with headcount; a 25-person Business team pays $500–600 a month | One flat price per workspace, unlimited members |
| Free plan as funnel | Free workspaces with 2+ members capped at [1,000 blocks](https://developers.notion.com/reference/workspace-block-limits); 10 guests | Small teams are forced to pay almost immediately | A real free team plan: 3 members, unlimited guests, no block cap |
| AI bundling | Full Notion AI only on Business and Enterprise; Free and Plus get a trial | Teams on Plus pay for Business to get AI | Use your own key or a local model on every plan |
| AI credits | [Custom Agents billed at $10 per 1,000 credits](https://www.notion.com/help/buy-and-track-notion-credits-for-custom-agents) since 2026-05-04, Business and Enterprise only | Metered cost on every agent run; [own Anthropic account not possible](https://www.notion.com/help/use-claude-agents-in-notion) for Claude agents | No meter; managed AI optional at cost |
| API and MCP gating | [Hosted MCP](https://developers.notion.com/docs/mcp) on all plans, but MCP tokens, unlimited SQL queries and suggested edits need Business; [API limits](https://developers.notion.com/reference/request-limits) are 180 vs 600 requests a minute by plan | Automation costs more on cheaper plans | Same API and MCP limits on every plan |
| Lock-in | Lossy export: computed formula values, one view per database, no re-import | Migration pain is the main switching barrier | Open-format import (Markdown, CSV, HTML); Markdown export that round-trips |

**What Notion has closed since v1**

- [Offline mode](https://www.notion.com/help/use-pages-offline) shipped in December 2025 on the desktop and mobile apps. It has real limits: no web offline, databases cache only the first 50 rows of the first view, subpages are not downloaded, and only one of two conflicting offline property edits is kept. "Full offline" is still a differentiator, but only for databases and the web.
- Notion launched a Markdown content API (read and write) in February 2026 and a Views API in March 2026. That makes leaving Notion easier for teams. Our product doesn't use these APIs (see the clean-room policy).
- Guests are free on Notion too, limited to pages they are invited to. "Free guests" alone is not a wedge; *unlimited members* is.

**Strategic bet, revised.** Flat pricing and unmetered AI are the levers Notion can't match without losing revenue, so they lead the pitch. Open formats and hands-on onboarding are what make switching safe. Local-first is a quality advantage, not the headline.

## Competitive landscape

No one combines flat pricing, deep databases and open formats in and out. Huly already sells flat, unlimited-user plans, and AFFiNE already offers bring-your-own-key AI, so neither wedge is unique on its own. The combination, and database depth, are what's open.

| Product | Pricing | License | Offline | AI | Notion import |
| --- | --- | --- | --- | --- | --- |
| [Huly](https://huly.io/pricing) | **Flat per workspace, unlimited users**: $0 / $19.99 / $99.99 / $399.99 a month, tiered by storage and traffic | EPL-2.0 | Self-hostable | Not yet defined | Not verified |
| [AFFiNE](https://affine.pro/pricing) | Free for 3 members; Pro $6.75 a month flat for up to 10; Team $10 per seat; AI add-on $8.90 | MIT client, proprietary backend edition | Yes | Add-on; own key for OpenAI, Anthropic, Gemini when self-hosted | Not verified |
| [AppFlowy](https://appflowy.com/pricing) | $12–16 per member; guest editors free | AGPL-3.0 | Yes | Local AI via Ollama, free | From export ZIP; users report failures on large imports |
| [Anytype](https://doc.anytype.io/anytype/resources/memberships) | Paid memberships; team tier planned | Source-available, not OSI | Yes, end-to-end encrypted | Experimental | [Via API](https://doc.anytype.io/anytype-docs/basics/import-export/migrate-from-notion); formulas become values, mentions become text |
| [Outline](https://www.getoutline.com/pricing) | $3–5 per user | BSL 1.1 | No | Business tiers | [API page picker](https://www.getoutline.com/integrations/notion); no databases |
| [Docmost](https://docmost.com/pricing) | $6 per seat, 10-seat minimum | AGPL-3.0 | No | Business tier | From ZIP; page structure only |
| [Craft](https://www.craft.do/pricing) | $5 per member, 3-member minimum | Proprietary | Yes | Bundled | Via token; skips linked databases |
| [Fibery](https://fibery.io/pricing) | $12–40 per user; guests free | Proprietary | No | Bundled credits; no own key | Not listed |
| [Obsidian](https://obsidian.md/pricing) | Free app; Sync $4–5 per user; commercial license optional since 2025 | Proprietary | Yes, local files | Plugins with own keys | [Via API](https://obsidian.md/help/import/notion); databases become Bases, linked sources dropped |
| [Confluence](https://support.atlassian.com/confluence-cloud/docs/learn-about-confluence-cloud-plans/) | Free to 10 users; then per user | Proprietary | No | Rovo bundled | Yes; synced blocks, buttons unsupported |
| [ClickUp](https://clickup.com/pricing) | $9–100 per user; AI credits extra | Proprietary | No | Bundled credits | From export |

Prices checked 2026-11-22 where the page could be opened. Anytype, Coda (now Superhuman Docs), Confluence and Loop render their pricing with JavaScript, so those figures are second-hand.

**What this means for us**

- *Flat pricing is proven but rare.* Huly sells flat plans tiered by storage. [Basecamp](https://basecamp.com/pricing) dropped per-user billing from Pro in August 2026 and now sells flat tiers up to Pro Unlimited at $199 a month. Both tier by usage or plan, not seats — the model our fair-use caps follow.
- *Databases are the moat.* People in [Hacker News threads](https://news.ycombinator.com/item?id=43378239) say they stay on Notion for databases, and that Outline and AppFlowy fall short there. Database depth gets the most engineering time after import.
- *Competitors lean on Notion importers; we won't build one.* That puts more weight on open-format import, onboarding help and database depth.
- *The open-source clones aren't usable code for us.* AppFlowy, Docmost and SiYuan are AGPL; Outline is BSL; Anytype is source-available.
- *Obsidian is still a reference for a small, user-funded team.* Its [About page](https://obsidian.md/about) lists 7 people and says it is funded by users, not investors. Its \~$25M ARR is a third-party estimate that can't be verified. It pays one-off bounties for its importer but has no general payout to plugin developers.

**Demand signals (Hacker News, 2025–2026).** Recurring complaints:

- slow loads, including a mobile app taking "10+ seconds" to open
- painful export and migration
- offline only for pages marked ahead of time
- per-user pricing that rules Notion out for nonprofits
- the May 2025 move of AI into Business, which raised that plan from $15 to $20

Threads: [1](https://news.ycombinator.com/item?id=43378239), [2](https://news.ycombinator.com/item?id=44954665), [3](https://news.ycombinator.com/item?id=43780176), [4](https://news.ycombinator.com/item?id=45271942), [5](https://news.ycombinator.com/item?id=50547980).

## Positioning

Target teams of 10 to 50 people who pay per seat for their workspace tool today and would pay more again to get AI. Below about 8 members a flat price saves little (see Pricing), so teams of 3 to 9 are served by the Free and Starter plans rather than targeted.

Priority segments, in order:

1. Agencies and consultancies, which share many pages with clients and contractors
2. Small software teams with technical members who hold AI keys
3. Research groups and privacy-minded organizations

**Wedges, re-ranked by evidence**

| Rank | Wedge | Customer pain (verified) | MVP deliverable | Why Notion is slow to match |
| --- | --- | --- | --- | --- |
| 1 | Flat workspace pricing | Business is $20–24 per member; the Free plan is capped at 1,000 blocks once a second member joins | One price per workspace, unlimited members and guests, fair-use caps | Per-seat revenue is its core model |
| 2 | Open formats in and out | Teams fear lock-in and the effort of moving | Markdown, CSV and HTML import with a published fidelity score; onboarding help for design partners | Lock-in helps retention |
| 3 | AI without a meter or upgrade | Full AI only on Business; agents billed per credit; no own-key option | Managed AI at cost by default, own key or local model optional, MCP on every plan | Credits are its newest revenue line |
| 4 | Open formats and real offline | Offline is app-only and caches 50 database rows; exports can't be re-imported | Markdown plus YAML export that round-trips; cached pages and databases work offline | Moving a cloud-first architecture is slow |

Two changes from v1:

- AI moves from second to third. Most agency and research buyers don't hold API keys, so *managed AI at cost* is the default and bring-your-own is the option.
- Open formats move up to second. The demand research shows lock-in and migration effort are why teams who complain about price still don't leave. v3 answers this with open formats and onboarding help, not a Notion importer.

Worth designing around but not in the MVP: a paid plugin marketplace with revenue sharing, and vertical editions for agencies or regulated fields.

## MVP scope

The MVP tests one thing: will a 10-to-50-person team on a per-seat tool switch when the bill is flat and its content comes in through open formats? Everything in it serves that test. Full offline editing of whole workspaces, native apps and the plugin marketplace come after the beta.

| Area | In the MVP | Deferred |
| --- | --- | --- |
| Editor | Paragraph, headings, lists, to-dos, toggles, quotes, code, callouts, dividers, images and files, basic tables, page links, mentions; embeds shown as link cards with previews | Synced blocks, equations, rich embeds |
| Workspace | Nested pages, sidebar, favorites, server full-text search, trash with restore, 10 starter templates | Template gallery, public sites, whiteboards |
| Collaboration | Live editing and presence, comments with threads, page history (snapshots), **notifications inbox, plus email and Slack notifications for mentions and replies** | Suggested edits, approvals |
| Databases | Table and board views; text, number, select, multi-select, date, checkbox, person, URL, relation properties; filters and sorts; formulas in our own language; rollups | Calendar, timeline and gallery views; linked databases; automations |
| Permissions | Owner, admin, member, guest; page-level sharing; read-only link share; *guests see only invited pages and cannot create top-level pages* | SSO, SCIM, audit logs, data residency |
| Import and export | Import from Markdown (CommonMark and GFM), CSV and HTML; Markdown plus YAML export that round-trips | DOCX and OPML import |
| AI | Managed AI at cost; own provider key or OpenAI-compatible local endpoint; chat and inline assist; MCP server with scoped tokens on every plan | Agent builder, scheduled agents |
| Offline | Instant open of recently used pages and databases; offline edits queue and merge | Whole-workspace "available offline" with a storage budget |
| Platforms | Responsive web, installable PWA (Home Screen install prompt on iOS) | A phone app (Capacitor, tried in a post-beta spike); a desktop app (Tauri or Electron, decided by a post-beta spike) |
| Billing | Stripe subscriptions at flat workspace prices | Invoicing, enterprise contracts |

Added since v1, because their absence blocks migration: the notifications inbox with email and Slack, embeds as link cards, starter templates, and a clear definition of what guests can do.

Removed since v1: "full offline editing" as an MVP promise. It is replaced by cached instant-open plus queued edits, because whole-workspace offline sync brings permission and iOS storage problems that don't help test the hypothesis.

## Architecture and stack

The biggest change from v1: use two sync paths, not one. Yjs carries only rich-text page bodies. A relational sync engine carries everything with rows: the page tree, database rows and properties, permissions and comments. Yjs cannot partially load a document, and opening thousands of row documents to draw a grid is impractical. AppFlowy hit exactly this after making every row its own page in 2026.

&#91;embedded content: architecture · client, three services, two stores, external services\]

Rich text goes over the websocket to Hocuspocus. Rows, the page tree and permissions go through the relational sync engine. Everything else, including every external service, goes through the API.

Every license below was checked on 2026-11-22 against the repository LICENSE file and npm. No core component is blocked; the caveats are listed in their own table.

| Layer | Choice | License (checked) | Note |
| --- | --- | --- | --- |
| Language and monorepo | TypeScript, pnpm, Turborepo | Apache-2.0, MIT, MIT | One language across client and server |
| Web client | React, Vite, vite-plugin-pwa | MIT | Installable PWA; Home Screen install is required for reliable offline on iOS |
| Editor | TipTap 3 core + collaboration and caret extensions on ProseMirror | MIT | Comments, history, DOCX, Pages and Cloud are paid Pro features; build our own. Week-1 spike vs Lexical (MIT) |
| Rich-text sync | Yjs, y-prosemirror, Hocuspocus server and provider | MIT | One Yjs document per page body only; many documents multiplexed over one websocket |
| Relational sync | Zero (Rocicorp), with PowerSync as the fallback | Apache-2.0 | Week-1 spike. Query-driven partial sync of the page tree, rows, properties, comments and permissions |
| Local storage | y-indexeddb for page bodies; the sync engine's local store for rows | MIT; Apache-2.0 | IndexedDB is the durable copy; any SQLite/OPFS index must be rebuildable |
| API server | Node.js, Fastify, Zod | MIT | REST plus the MCP endpoint |
| Database | PostgreSQL, Drizzle ORM | PostgreSQL License, Apache-2.0 | Source of truth for both sync paths |
| Files | S3 API via AWS SDK v3; SeaweedFS for self-hosting or dev | Apache-2.0 | MinIO and Garage are AGPL, and MinIO's repository is archived |
| Auth | Better Auth | MIT | Email and OAuth; SSO deferred. Auth.js (ISC) is the fallback |
| Database UI | TanStack Table, dnd-kit | MIT | Virtualized table and board views |
| Formulas | Our own parser and evaluator | n/a | HyperFormula is GPL-3.0 or paid |
| Import parsing | unified and remark (Markdown), cheerio (HTML), papaparse (CSV) | MIT | Generic readers only; no code specific to any other product |
| AI and agents | Provider SDKs, MCP TypeScript SDK | MIT, moving to Apache-2.0 | OpenAI-compatible endpoints for local models |
| Billing | Stripe Node SDK | MIT | Flat workspace plans |
| Testing | Vitest, Playwright | MIT, Apache-2.0 | Golden-file tests for import |
| License audit | `pnpm licenses list --json` + an allowlist script; license-checker-rseidelsohn as a second check | MIT, BSD-3-Clause | pnpm can list licenses but cannot enforce an allowlist on its own |

**License caveats found in verification**

| Item | Finding | Action |
| --- | --- | --- |
| TipTap Pro | Comments, document history, DOCX, Pages, track changes, AI Toolkit and Cloud are paid | Build comments and history ourselves; never install from the `@tiptap-pro` registry |
| BlockNote | Core is MPL-2.0; the `xl-*` packages are GPL-3.0 or commercial | Excluded |
| HyperFormula | GPL-3.0 or proprietary | Excluded; write our own formula engine |
| MinIO, Garage | AGPL-3.0; the MinIO repository is archived | Use SeaweedFS (Apache-2.0) or a hosted bucket |
| Liveblocks | Client SDKs are Apache-2.0; server and CLI are AGPL | Not used |
| wa-sqlite | The npm name belongs to an unrelated publisher | If used, install from the GitHub repository |
| PowerSync | Now Apache-2.0; earlier versions were FSL | Re-check the exact version before adopting |

Two decisions are week-1 spikes, each with a written decision record:

1. TipTap or Lexical, tested at 5,000 blocks.
2. Zero or PowerSync, tested on 10,000 rows with permission-scoped sync.

## Data model and sync

Rows live in Postgres and reach clients through the relational sync engine. Only a page's rich-text body is a Yjs document, and it is created when someone first opens the page. A 10,000-row database therefore loads as 10,000 table rows, not 10,000 CRDT documents.

| Entity | Stored as | Synced by | Notes |
| --- | --- | --- | --- |
| Workspace, member | Postgres rows | Relational sync | Roles: owner, admin, member, guest. Guest rights are defined in Permissions below |
| Page | Postgres row (title, icon, parent, order) + optional Yjs body | Relational sync + Hocuspocus | Parent pointer gives the sidebar tree; the body is created when the page is first opened |
| Database | Page row + schema and view rows | Relational sync | Properties are typed and versioned; views are rows, not blobs |
| Row | Page row + property values (JSONB, typed columns for indexed properties) | Relational sync | Row body opens as its own Yjs document only on click |
| Relation | Join table | Relational sync | Two-way relations are kept consistent on the server |
| Comment | Postgres rows anchored to a block id | Relational sync | Kept out of the Yjs document so history stays clean |
| Page history | Encoded Yjs snapshots with a retention period | Server only | Garbage collection stays on; no gc:false |
| Attachment | Object storage + metadata row | API | Content-addressed keys |
| API token | Hashed, scoped Postgres row | API | Used by MCP and REST |
| Search index | Postgres full-text on the server; small local index of cached pages | Derived | Offline search covers cached pages only |

**Sync and storage rules**

1. Clients write locally first. Rows go through the sync engine's mutators; page bodies through Yjs over one multiplexed Hocuspocus websocket.
2. The server checks access on every sync scope and document connection. The client never decides access.
3. Page bodies are stored as an update log, compacted into snapshots after N updates or 5 minutes idle. This is our own code: the stock Hocuspocus database extension writes the full state on every save and keeps no log.
4. History keeps periodic snapshots with an expiry, as AFFiNE and Outline do; it does not keep every edit forever.
5. Hocuspocus servers are sharded by document id and unload idle documents. The Redis extension only relays messages between instances; it does not store anything.
6. A background worker derives backlinks, mentions and search vectors from snapshots, never from client claims.

**Offline and caching, stated honestly**

- *MVP:* any page opened in the last N days opens instantly from cache. Edits made offline queue and merge on reconnect. Databases cache the views the user has opened.
- *Post-beta:* "make available offline" for whole teamspaces, with an explicit storage budget.
- *iOS:* reliable only once installed to the Home Screen with persistent storage granted. In a plain Safari tab, data can be removed after 7 days without use. The app prompts for install and shows clearly what is cached.

**Permissions and revocation**

- Sync scopes follow permission boundaries: the workspace, then the teamspace, then shared pages.
- Guests see only pages shared with them and cannot create top-level pages. Their device caches only what they are allowed to read.
- When access is revoked, the server sends purge events on the next connection and stops sending updates.
- Data already on a device that never reconnects cannot be taken back. The security page says so, and Business admins can turn off offline caching for guests.

**Performance plan for the 150 ms target**

At 5,000 blocks, ProseMirror's cost is the editable DOM, not storage. BlockNote's own test measures roughly 32–40 ms per keystroke at that size.

The target is first paint of the visible blocks from a cached render under 150 ms, then the editor mounts. Measure full interactivity separately, with a goal under 400 ms.

**Open-format export** is unchanged from v1. Each page becomes a Markdown file with YAML front matter, folders mirror the tree, and each database becomes a folder of row files plus a schema file. Importing that layout must reproduce the workspace.

## Import from open formats

The product has no Notion importer and reads no Notion-specific format. Teams bring content from any source through three open formats, and anything exported from our product can be imported again without loss.

| Format | What maps | What doesn't |
| --- | --- | --- |
| Markdown (CommonMark and GFM), in folders | Page tree from folders; headings, lists, to-dos, quotes, code, tables, images and links; YAML front matter becomes page properties | Colors and layout columns; unknown constructs are kept as plain text and flagged |
| CSV (RFC 4180) | One database per file; column types inferred (number, date, checkbox, select, URL) and confirmed by the user before writing | Formulas and relations arrive as values; teams rebuild them, with help during onboarding |
| HTML | Rich text, tables, images and links | Scripts and styles are dropped |
| Our Markdown and YAML export | Everything, including formulas, relations and views | Nothing; this is the round-trip format |

**How the importer works**

1. Upload a ZIP or a folder. One generic reader per format turns files into an intermediate form of pages, blocks, databases and attachments.
2. Preview what maps exactly, approximately or not at all, and confirm the inferred CSV column types.
3. Write through the normal sync path so permissions and indexes apply.
4. Rewrite relative links between files once all pages exist. Links that can't be resolved become visible placeholders.
5. Re-runs are idempotent on file path plus content hash, so a team can import again while it moves over.

**Fidelity score.** It is scored per construct and per format, weighted by what users notice: 1 for blocks, 5 for database columns and views, 10 for relations and formulas in our own round-trip format. It is measured against golden files we write ourselves. CI fails if any construct's score drops. The import report lists items mapped, items approximated, and items skipped with the reason.

**Formulas.** Our formula language follows the OASIS OpenFormula standard (ODF 1.3 Part 4) for function names and behavior, and adds references to database properties. Spreadsheet users already know these functions, and a public spec gives us something to test against other than another product's behavior.

**Onboarding help.** For design partners, we help rebuild databases, relations and formulas after a CSV import. Partners export from their current tool themselves. We handle only the resulting Markdown, CSV or HTML files, delete them after the import, and never commit them as fixtures.

**Acceptance:** golden files covering every MVP block and property type in each format, plus the import check run on at least 10 partner uploads with their permission.

## Pricing model

Charge per workspace, never per person. Add a capped Starter tier so teams of 4 to 10 also save, and raise Team from $79 to $99. At v1's prices, Team cost more than Notion Plus below 8 members, and Free left a gap at 4 to 7.

&#91;embedded content: Notion annual per-member prices from notion.com/pricing, checked 2026-11-22; our tiers are proposals\]

The gap widens with every hire. Against Notion Business, which is the fair comparison because our plans include AI, Team is cheaper from 5 members and Business from 13.

| Plan | Proposed price | Members | Included |
| --- | --- | --- | --- |
| Free | $0 | Up to 3 | Unlimited guests, 2 GB, no block cap, open-format import, own-key AI |
| Starter | $39 a month | Up to 10 | Unlimited guests, 50 GB, 30-day history, managed AI at cost |
| Team | $99 a month | Unlimited (fair use 100) | 250 GB, 1-year history, API and MCP |
| Business | $249 a month | Unlimited | 1 TB, audit log, admin controls such as no offline cache for guests, priority support; SSO after the MVP |
| Managed AI | Provider cost + 10% | Any plan | Billed monthly with a spending cap; own key or local model costs nothing |

**Where each tier breaks even against Notion** (annual prices)

| Our plan | vs Notion Plus ($10 per member) | vs Notion Business ($20 per member) |
| --- | --- | --- |
| Starter, $39 | Cheaper from 4 members | Cheaper from 2 members |
| Team, $99 | Cheaper from 10 members | Cheaper from 5 members |
| Business, $249 | Cheaper from 25 members | Cheaper from 13 members |

**Precedents.** [Basecamp](https://basecamp.com/pricing) moved Pro to flat tiers in August 2026: Pro $79 for 10 users, up to Pro Unlimited at $199. [Huly](https://huly.io/pricing) tiers by storage and traffic, not seats. Both cap usage rather than people, and our fair-use limits follow that model. Basecamp's published prices conflict across its own page and price trackers, so confirm them before quoting.

**Revenue per account is the risk.** A 50-person team on Team pays about $2 per member, against $20 on Notion Business. The model only works if infrastructure costs per workspace stay small and flat. Measure them in the beta before fixing prices:

```latex
\text{gross margin} = \frac{\text{price} - (\text{storage} + \text{sync memory} + \text{bandwidth} + \text{support})}{\text{price}} \geq 0.80
```

**Fair-use caps**, published openly:

- storage per plan
- concurrent sync connections
- import jobs per month
- over 100 members moves a workspace to Business

Managed AI is always billed at cost, so AI can't erode margin. All prices are proposals to test in partner interviews.

## Go-to-market and design partners

Recruiting design partners is on the critical path, so it starts in week 0. The first public tools are a flat-price calculator and an import check, both live around week 6. Neither connects to any other product.

**Lead magnets**

- Flat-price calculator: a team enters its size and what it pays per seat today, and sees what it would pay with us as it grows, side by side with Notion's published Plus and Business prices (dated).
- Import check: a team uploads a Markdown, CSV or HTML export and gets a report of what would carry over exactly, approximately or not at all. It reuses the importer's read and map stages without writing anything.
- Each check brings in a qualified lead. Uploaded files are deleted after the report.

**Design-partner program**

| Step | Target | By |
| --- | --- | --- |
| Interview teams of 10 to 50 that pay per seat for a workspace tool | 30 interviews | Week 4 |
| Sign design partners (free Team plan for 12 months in return for feedback) | 10 signed | Week 4 |
| Signed partners | 20 | Week 10 |
| Partners running side by side with their current tool | 10 | Week 14 (beta) |
| Partners fully moved over | 20 | Week 20 |

**Channels, in order**

1. Direct outreach to agencies and consultancies with large guest or contractor lists. Per-seat pricing hits them hardest.
2. Landing pages about per-seat costs and open formats, such as "Notion pricing calculator", "Notion vs. flat pricing" and "export your workspace to Markdown".
3. Communities where cost-sensitive teams gather: nonprofits, research labs, indie software studios.
4. A launch on Hacker News once 10 partners are live, with the per-format fidelity scores published.

**Pitch in one line:** One flat price no matter how many people join, and your content in open formats you can take anywhere.

Not in the MVP: paid acquisition, a sales team, enterprise deals.

## Build plan

Eight overlapping milestones reach a private beta at week 14, and a go or no-go decision at week 20 based on day-30 retention. v1 planned 16 weeks with 3 to 4 engineers. v2 plans 20 weeks with 4, because it adds notifications and a second sync path and gives import a realistic window. Re-plan after the week-2 spikes.

&#91;embedded content: build plan · 8 milestones, 4 gates over 20 weeks\]

Import starts in week 4 so the import check can go live at week 6. Generic format readers are smaller than the v2 API importer, so M4 ends at week 11, two weeks earlier.

| Milestone | Weeks | Acceptance criteria |
| --- | --- | --- |
| M0 Spikes, counsel, recruiting | 0–2 | Editor and sync-engine decision records written; license audit and clean-room check in CI; counsel opinion on the clean-room policy and trademark search; 10 partner interviews; staging live |
| M1 Editor and page bodies | 2–6 | All MVP block types; Yjs bodies persist and compact; first paint under 150 ms on a 5,000-block page |
| M2 Sync, auth, permissions | 3–8 | Rows sync with permission scopes; two clients merge offline edits; guest rules enforced on the server; revocation purges |
| M3 Databases v1 | 7–12 | Table and board views, all MVP property types, relations, formulas in our OpenFormula-based language; 10,000 rows filter and sort under 200 ms |
| M4 Open-format import | 4–11 | Import check live by week 6; Markdown, CSV and HTML import; fidelity targets met on in-house golden files; idempotent re-runs |
| M5 Comments and notifications | 8–12 | Threads, inbox, email and Slack for mentions and replies; page history restore |
| M6 AI and MCP | 11–14 | Managed AI at cost, own key and local endpoint; MCP with scoped tokens; agent edits appear in history |
| M7 Beta, billing, hardening | 14–20 | Stripe flat plans; 20 partners moved over; security review; backup and restore drill; iOS install tested |

## Protecting the product

The product is protected in three ways: legally, by owning the code and the name; competitively, by being hard to copy; and technically, by keeping customer data safe. The legal gaps are the most urgent because they are cheap to close now and expensive to fix later. None of this is legal advice; counsel reviews it in week 0 with the clean-room policy.

**Legal: own the code, the name and the record**

- **The code stays closed source.** The license allowlist admits only permissive licenses, so nothing in the stack obliges us to publish our code. That is the main reason AGPL, GPL, SSPL and BUSL are denied: an AGPL library in a hosted product can require us to release our source.
- **Independent creation is on record.** The clean-room policy, the CI check and the decision records show the product was built without Notion's technology. That record is our defense against a copying claim.
- **Everything the team writes belongs to the company.** Every founder, employee and contractor signs an IP assignment agreement before writing code. Without one, a contractor can own what they wrote.
- **The name is protected.** Pick the brand after a trademark search, then file the mark and register the domain.
- **Know-how stays private.** The sync tuning, formula engine and fidelity scoring stay in private repositories under confidentiality agreements. At this size, trade secrets protect better than patents.
- **The hosted service has terms.** Terms of service bar reverse engineering, scraping and resale, and a privacy policy and data-processing agreement cover customer data.

**Competitive: be hard to copy**

- **Flat pricing.** Notion earns per seat. Matching a flat price would cut its own revenue, so it is the lever Notion is slowest to pull.
- **Database depth and speed.** These get the most engineering time after import, and they take competitors the longest to match. Open-source clones fall short here.
- **Earned trust.** Design-partner relationships, a published fidelity score and a record of keeping data safe build up over time and can't be copied.
- **Retention through quality, not lock-in.** Open formats make leaving easy, on purpose: it is the pitch against per-seat incumbents. The trade-off is that retention must be earned every month, which is why day-30 retention decides go or no-go at week 20.

**Technical: keep customer data safe**

- Access is checked on the server for every sync scope and document connection; the client never decides.
- Revoked access sends purge events; the security page says plainly that data on a device that never reconnects can't be recalled.
- API and MCP tokens are hashed and scoped.
- A security review and a backup-and-restore drill happen before the beta (M7).

**Actions**

| Action | Owner | By |
| --- | --- | --- |
| IP assignment agreements signed by every founder and contributor | Founder, counsel | Week 0, before any code |
| Counsel reviews the clean-room policy, license inventory and this section | Counsel | Week 0 |
| Trademark search, then pick the name and file the mark; register the domain | Founder, counsel | Week 4 |
| Repositories private; confidentiality agreements for contractors and design partners | Founder | Week 0 |
| Terms of service, privacy policy and data-processing agreement | Counsel | Week 14 (beta) |
| Security review and backup-and-restore drill | Engineering | Week 20 (M7) |

## Risks, license guardrails and open questions

The top three risks are now whether teams will move without a direct importer, recruiting design partners, and sync scale for databases. Each has an owner and a week-0 action.

| Risk | Impact | Mitigation | First check |
| --- | --- | --- | --- |
| Moving without a direct importer is too much work | Teams like the price but don't switch | Open-format import with a preview; onboarding help rebuilding databases and formulas; measure time to move per partner | Week 6 import check on 3 partner exports |
| Notion code, data or design gets into the product | Legal exposure; breaks the founding rule | Clean-room policy in CLAUDE.md; CI check for Notion packages, domains and names; fixtures written in-house; designs reviewed against our own specs | Every build |
| Too few design partners | No retention signal | Recruiting starts in week 0; the calculator and import check bring in leads from week 6 | 10 committed by week 4 |
| Database sync doesn't scale | 10,000-row tables are slow, as AppFlowy found | Relational sync for rows; Yjs only for page bodies; 10k-row benchmark in the spike | Week 2 |
| Rebuilding formulas puts teams off | Databases feel incomplete after import | Spreadsheet-style formulas people already know; formula templates; onboarding help | Week 10 partner sessions |
| Sync bugs corrupt or leak documents | Loss of trust, security incident | Server-side access checks per scope, property-based sync tests, snapshot backups, purge on revocation | Ongoing |
| iOS storage eviction | Offline data lost on iPhone | Home Screen install prompt, persist(), IndexedDB kept as the durable copy | M1 test on real devices |
| Notion matches flat pricing or adds own-key AI | Wedges 1 and 3 weaken | Lead with open formats and offline quality, which are slower to copy | Quarterly review |
| Heavy workspaces break the flat price | Margin loss | Fair-use caps on storage, AI at cost, and members above 100 move to Business | Unit-economics model in M6 |
| Large imports are slow | First impression suffers | Resumable background jobs and a progress UI | M4 |

**License guardrails** (unchanged policy; findings in Architecture)

- Allow: MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, PostgreSQL, Unlicense, CC0.
- Review manually: MPL-2.0 and LGPL.
- Deny: GPL, AGPL, SSPL, BUSL, FSL, Elastic License, and any source-available or "commercial or GPL" dual license unless a commercial license is bought.
- Check transitive dependencies on every lockfile change. pnpm lists licenses but needs a wrapper script to enforce the allowlist.
- Never install from paid registries. The license audit blocks `@tiptap-pro/*` by name, and a decision record can't unblock it.
- Don't use another product's name, logo or branding. Counsel reviews the final license inventory before launch. This document is not legal advice.

**Open questions**

- Who are the first 20 design partners? (founder, by week 4)
- TipTap or Lexical; Zero or PowerSync? (week-2 decision records)
- Final prices and fair-use caps after 15 partner interviews
- Hosting: one US region at launch, EU region when a partner requires it?
- Brand name, domain and trademark check
- Is 20 weeks with 4 engineers affordable, or do we cut databases to table view only?
- Desktop app after the beta: Tauri or Electron? Tauri is far smaller and uses the system web engine, which means WebKit on macOS and Linux, where our offline-storage risks are. Electron bundles Chromium, so it behaves the same everywhere and can use native SQLite through Node. Both are MIT-licensed. A spike runs both through the offline-cache and 5,000-block editor tests: Tauri wins if WebKit storage proves reliable, Electron if not. (post-beta spike)
- Phone app after the beta: is Capacitor worth it over the Home Screen app? It is MIT-licensed and wraps the web app for iOS and Android, which adds the app stores, push notifications and native SQLite. It still runs in the phone's own web engine, and each release then goes through store review. (post-beta spike, beside the desktop one)

## Claude Code handoff

Start Claude Code in an empty repository, give it this document, and have it finish the week-0 to week-2 spikes and the license audit before writing product code. The layout, rules and first tasks below can be copied into a CLAUDE.md and an issue list.

**Repository layout**

```text
/apps/web               React + Vite client (PWA)
/apps/server            Fastify API, MCP endpoint, import jobs
/apps/sync              Hocuspocus service for page bodies
/apps/zero-cache        Relational sync service (Zero or PowerSync, per spike)
/packages/schema        Block, property and view types; Zod schemas; Drizzle tables
/packages/editor        Editor wrapper and block definitions
/packages/import        Open-format readers (Markdown, CSV, HTML), intermediate form, mapping, fidelity score
/packages/export        Markdown + YAML exporter and re-importer
/packages/formula       OpenFormula-based parser, type checker and evaluator
/packages/notify        Notification inbox, email and Slack delivery
/docs/decisions         One decision record per dependency or design choice
/docs/research          Market research and competitor notes
/tools/license-audit    pnpm licenses JSON + allowlist check, run in CI
/tools/clean-room       CI check: no Notion packages or API domains; no Notion names in apps or packages
/fixtures/open-formats  Golden-file workspaces written in-house
```

**Standing rules for CLAUDE.md**

- **Never use Notion technology.** No Notion API, SDK or packages; no code that handles Notion's file formats; no Notion workspaces, templates, assets, docs or UI copy; don't consult Notion's product when designing a feature. Importers handle open formats generically. The clean-room check must pass.
- Add a dependency only after checking its license against the allowlist and writing a decision record. Never install from paid registries: the license audit blocks @tiptap-pro/\* by name, and no exception can unblock it. Don't copy code from TipTap Pro docs or examples either; comments, history and DOCX export are ours to build.
- Never add GPL, AGPL, SSPL, BUSL, FSL or source-available code, including transitive dependencies.
- Rich text goes in Yjs; anything with rows goes in Postgres and the relational sync engine. Never put database rows in Yjs documents.
- **The document format is ours, not the editor's.** Page bodies are stored as Yjs documents holding a ProseMirror schema we define in packages/editor. Only packages/editor and apps/web may import @tiptap/\*; storage, sync, import, export and every other package use our schema, prosemirror-\* and y-prosemirror. Never store TipTap's JSON output or TipTap-only attributes. Replacing TipTap must mean rewriting the editor wrapper, not migrating data.
- Permission checks happen on the server only. Every sync scope and document connection checks access, and revocation sends purge events.
- Every feature ships with tests. Import changes must not lower any construct's fidelity score.
- Keep the importer, formula engine, exporter and notifier in their own packages, with no UI imports.
- Fixtures are written in-house. Never commit files a partner uploaded.
- Prefer small pull requests that each leave the app buildable and tested.
- Don't copy another product's name, branding or proprietary assets.

**First tasks (weeks 0 to 2)**

1. Scaffold the monorepo with pnpm, Turborepo, TypeScript, Vitest, Playwright and CI
2. Build the license audit from pnpm licenses list --json plus an allowlist, and fail CI on violations
3. Build the clean-room check: fail CI on Notion packages in the lockfile, Notion API domains anywhere, and Notion names in product code (apps and packages)
4. Spike A: TipTap vs Lexical with Yjs on a 5,000-block page; measure first paint and keystroke latency; write the decision record
5. Spike B: Zero vs PowerSync on a 10,000-row database with permission-scoped sync and offline edits; write the decision record
6. Spike C: Hocuspocus with an update log and snapshot compaction in Postgres; multiplex 50 documents over one socket
7. Define block, property and view schemas in the schema package
8. Open-format readers: Markdown folders with front matter, CSV with type inference, HTML; print a first fidelity report on in-house golden files
9. Write the formula grammar from the OpenFormula spec, with 60 test formulas covering math, text, dates, logic and property references
10. Test iOS Home Screen install: persist() granted, IndexedDB survives 8 days without use
11. Stand up staging with seeded demo data

**Definition of done for each milestone:**

- acceptance criteria pass in CI
- the license audit and clean-room check are clean
- a short demo script exists
- decision records are up to date
- the fidelity score has not dropped

**Working mode:** have Claude Code plan each milestone first and review the plan, then build in small steps. Run the tests, the license audit and the fidelity suite after every change.

## Sources

Pages opened between 2026-11-20 and 2026-11-22. Licenses were checked against repository LICENSE files and npm metadata. Pages that render with JavaScript or refused automated fetches (Notion's legal pages, Reddit, several vendors' pricing pages) are noted where they apply.

**Notion: pricing, AI, platform**

- [Notion pricing](https://www.notion.com/pricing) · [Notion credits for Custom Agents](https://www.notion.com/help/buy-and-track-notion-credits-for-custom-agents) · [Custom Agents beta lessons](https://www.notion.com/blog/what-we-learned-during-the-custom-Agents-beta) · [Claude agents in Notion](https://www.notion.com/help/use-claude-agents-in-notion)
- [Members, admins and guests](https://www.notion.com/help/add-members-admins-guests-and-groups) · [Workspace block limits](https://developers.notion.com/reference/workspace-block-limits) · [Notion MCP](https://developers.notion.com/docs/mcp)
- [Offline pages](https://www.notion.com/help/use-pages-offline) · [How Notion went offline](https://www.notion.com/blog/how-we-made-notion-available-offline) · [WASM SQLite in the browser](https://www.notion.com/blog/how-we-sped-up-notion-in-the-browser-with-wasm-sqlite)
- [Sacra: Notion at $865M](https://sacra.com/research/notion-at-865m-year-growing-82-yoy/) · [Notion: 100 million users](https://www.notion.com/blog/100-million-of-you) · [Fortune, June 2026](https://fortune.com/2026/06/12/it-isnt-our-goal-for-design-to-be-distinctive-says-notion-design-head-randy-hunt-on-prioritizing-quality-over-novelty-when-building-ai-apps/) · [9to5Mac: Notion Mail shutdown](https://9to5mac.com/2026/06/25/notion-shutting-down-its-ai-powered-email-client-including-mac-and-ios-apps/)

**Architecture**

- [Yjs subdocuments](https://docs.yjs.dev/api/subdocuments) · [One large Y.Doc or many](https://discuss.yjs.dev/t/one-large-y-doc-or-many-smaller-y-doc/922) · [Yjs memory in production](https://discuss.yjs.dev/t/understanding-memory-requirements-for-production-usage/198) · [Hocuspocus scalability](https://tiptap.dev/docs/hocuspocus/guides/scalability)
- [WebKit storage policy](https://webkit.org/blog/14403/updates-to-storage-policy/) · [SQLite WASM persistence](https://sqlite.org/wasm/doc/trunk/persistence.md) · [WebKit bug 301520](https://bugs.webkit.org/show_bug.cgi?id=301520)
- [ProseMirror vs Lexical performance](https://discuss.prosemirror.net/t/prosemirror-vs-lexical-performance-test/7681) · [Zero status](https://zero.rocicorp.dev/docs/status.mdx.md) · [Linear delta sync](https://linear.app/now/rebuilding-delta-sync-read-path) · [Ink & Switch Keyhive](https://www.inkandswitch.com/keyhive/notebook/) · [AppFlowy large-grid thread](https://forum.appflowy.com/t/appflowy-actually-doesnt-really-work-well-for-grid-with-large-number-of-rows-due-to-lack-of-pagination/4232)

**Competitors and pricing**

- [Huly](https://huly.io/pricing) · [AFFiNE](https://affine.pro/pricing) · [AppFlowy](https://appflowy.com/pricing) · [Docmost](https://docmost.com/pricing) · [Outline](https://www.getoutline.com/pricing) · [Fibery](https://fibery.io/pricing) · [Craft](https://www.craft.do/pricing) · [Obsidian](https://obsidian.md/pricing) · [Obsidian About](https://obsidian.md/about) · [ClickUp](https://clickup.com/pricing) · [Basecamp](https://basecamp.com/pricing)

**Open formats**

- [CommonMark spec](https://spec.commonmark.org/) · [GitHub Flavored Markdown spec](https://github.github.com/gfm/) · [RFC 4180 (CSV)](https://www.rfc-editor.org/rfc/rfc4180) · [OpenFormula (ODF 1.3 Part 4)](https://docs.oasis-open.org/office/OpenDocument/v1.3/os/part4-formula/OpenDocument-v1.3-os-part4-formula.html)
