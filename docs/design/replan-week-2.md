# Re-plan at week 2

Status: **accepted (2026-12-07): the new order and M1b.** The product owner runs partner recruiting, from week 3. The cut order is still open ("Decisions for you", 3). The proposal says to re-plan after the week-2 spikes ([proposal v3](../research/proposal-v3.md), "Build plan"). This re-plan keeps the proposal's dates and changes the order of the work. Week 0 started on 22 November 2026, when the repository was created.

## Where we are

| Milestone | Proposal's weeks | State on 7 December (end of week 2) |
| --- | --- | --- |
| M0 Spikes, counsel, recruiting | 0–2 | Spikes A, B and C decided; the license and clean-room checks are in CI. **Open:** counsel and the trademark search, partner interviews (none yet), staging not live. |
| M1 Editor and page bodies | 2–6 | Built (16 pull requests). **Open:** staging on Coolify. Image and file uploads, file blocks and link-card previews were left for when the server handles files, and no milestone owns them yet. |
| M2 Sync, auth, permissions | 3–8 | 15 of about 24 pull requests merged or open (through 9a, #33). **Left:** 9b, 9c, 10a–10c, 11, 12, 13 and 14. |
| M3 Databases v1 | 7–12 | The formula grammar, parser and evaluator exist (`packages/formula`). There are no database tables, views or row sync yet. |
| M4 Open-format import | 4–11 | The readers and fidelity score exist (`packages/import`). **Left:** the import check (a public tool, due at week 6), importing into a workspace, re-runs, and the Markdown and YAML export (`packages/export` doesn't exist yet). |
| M5 Comments and notifications | 8–12 | Not started. |
| M6 AI and MCP | 11–14 | Not started. |
| M7 Beta, billing, hardening | 14–20 | Not started. The flat-price calculator is built. |

**Pace.** 32 pull requests merged over 8 working days (16 calendar days), each reviewed and merged one at a time:
- M1 took 16 pull requests over 2 working days.
- M2's first 14 took 2 working days, after a day of planning and research.

That pace comes from plans written before the coding. M3 to M6 have no plans yet, and each needs a day of planning and research first, as M2 did.

## What's left, in pull requests

These are estimates, sized like M1's and M2's pull requests. They will move as each milestone's plan is written.

| Work | Pull requests | Notes |
| --- | --- | --- |
| Rest of M2 | 9 | 9b, 9c, 10a–10c, 11, 12 (read-only links, cut first if late), 13 and 14 |
| Workspace gaps from the MVP scope | 7 | Image and file uploads with file blocks; link-card previews; favorites; server full-text search; 10 starter templates; the PWA install. **No milestone owns these yet;** this re-plan gives them to a new **M1b**. |
| M3 Databases v1 | 14 | Tables and row sync; the table view; property types; the board view; filters and sorts; relations and rollups; formulas in the views; the 10,000-row timing; acceptance tests |
| M4 Import and export | 7 | The import check; importing into a workspace as jobs; idempotent re-runs; the Markdown and YAML export, and its round trip |
| M5 Comments, notifications, history | 7 | Threads; the inbox; `packages/notify` with email and Slack; snapshots and restore |
| M6 AI and MCP | 8 | Managed AI at cost with metering; your own key or a local endpoint; chat and inline assist; the MCP server with scoped tokens; agent edits in history |
| M7 Billing and hardening | 6 | Stripe flat plans; the backup and restore drill; fixes from the security review; the iOS install test |
| **Total** | **about 58** | |

At 3 to 5 pull requests per working day, counting each milestone's planning day, that is **12 to 20 working days of building.** At the pace so far (about half of all days are working days), building is **done by late January or early February 2027.**

## What limits the date

Building isn't what limits the beta. These things don't get faster with more code:

1. **Design partners.** The beta means 10 partners running us beside their current tool by week 14. The proposal wanted 30 interviews and 10 signed partners by week 4 (20 December). None have started. **This is the critical path.**
2. **Staging, live.** Partners need a working copy: Coolify, Postmark's DNS records and Google sign-in, checked by hand (`deploy/sign-in.md`). Only you can do these.
3. **The import check by week 6 (3 January).** It's a lead magnet for recruiting partners, so it moves ahead of the rest of M4.
4. **The iOS install test.** It needs 8 days without use, so start it now rather than at the end.
5. **Counsel and the trademark search.** They're needed before the name goes on landing pages, before the Hacker News launch, and before Stripe.
6. **A Stripe account.** It needs a legal entity and Stripe's identity checks, which take days.
7. **The go/no-go decision** needs 20 partners fully moved over and 30 days of retention data. It can't come earlier than 30 days after partners move in, however fast we build.

## The new order

| Week (starts) | Building | Not building (you) |
| --- | --- | --- |
| 3 (7 Dec) | M2: 9b, 9c, 10a–10c, so the sidebar runs on synced rows | Partner outreach starts; staging on Coolify; Postmark and Google checks; start the iOS test |
| 4 (14 Dec) | M2: 11 (sharing screens), 13 (cleanup), 14 (acceptance); 12 if on time. Plan M4's import check | First interviews; counsel engaged |
| 5–6 (21 Dec–3 Jan) | **The import check, live by week 6.** M1b: uploads, search, favorites. Plan M3 | Interviews continue; holidays are a risk to these two weeks |
| 7–8 (4–17 Jan) | M3, databases | Sign the first partners |
| 9 (18 Jan) | M4: import into a workspace, and export | Partners try their own imports on staging |
| 10 (25 Jan) | M5: comments, notifications, history. M1b: templates and the PWA | 20 partners signed (the proposal's week-10 target) |
| 11 (1 Feb) | M6: AI and MCP | Stripe account |
| 12 (8 Feb) | M7: Stripe plans, the backup drill, fixes from the security review | Security review |
| 13 (15 Feb) | Slack. Fixes from partners | |
| **14 (22 Feb)** | **Private beta:** 10 partners running beside their current tool | |
| 15–20 (to 11 Apr) | Fixes; partners move over fully | **Go/no-go at week 20,** from day-30 retention |

**The proposal's dates hold:** private beta in week 14 (22 to 28 February 2027) and go/no-go in week 20 (by 11 April 2027). The building has about two weeks of slack. Recruiting partners has none.

## What changes from the proposal

- **New M1b, workspace completeness:** uploads, link previews, favorites, search, templates and the PWA. They were in the MVP scope but in no milestone.
- **The import check moves ahead of the rest of M4,** since it serves recruiting. The rest of M4 waits for M3, because importing a CSV makes a database.
- **M2's read-only links (PR 12) stay the first thing cut.** If cut, they move to week 13.
- **If building runs late, cut in this order:**
  1. Slack notifications (email stays);
  2. read-only links;
  3. board view (the table view stays);
  4. starter templates beyond 3.

  AI at cost and the MCP server stay in: they're part of the pitch.
- **Each milestone starts with a plan and its review, as M2's did,** so the 58 pull requests become a real list one milestone at a time.

## Decisions for you

1. ~~Accept the new order and the M1b milestone?~~ Accepted, 2026-12-07.
2. ~~Who runs partner recruiting, starting this week?~~ The product owner, from week 3 (decided 2026-12-07).
3. Cut order if late: is the list above right?
