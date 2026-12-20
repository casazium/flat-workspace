# Security overview for partners

Two pages for the people who review us for your team. Each point links to the longer answer in [our security page](../security.md), and the [security review](../security-review.md) has the evidence: the tests and files behind each claim. Written for the private beta, December 2026. It describes how Decklepad works today, as we understand it; it isn't a warranty or part of any agreement, and the beta is provided as is, on a best-effort basis, with no uptime commitment (see the beta terms, at /terms in the app).

## Where your data lives

- **One virtual server we run**, with its database (Postgres) and your files on its disk. The same server also runs other services of ours, each in its own containers, and is deployed from a separate machine of ours. Files are kept by content hash, in a folder per workspace; workspaces never share a stored file.
- **Backups leave the server**, encrypted, to a separate bucket set to keep every version for 35 days, so the server's own key can't empty it (Object Lock, checked against the real bucket on 18 December 2026). The database can be brought back to any moment in the last 14 days, and from nightly copies for 35. Our targets, not promises: back within 2 hours of starting a restore, losing under 15 minutes of work. A first restore drill, on 18 December 2026, rebuilt our staging server from the bucket alone, end to end; staging then held a small database and no files, so it showed the steps work, not how long a full restore takes ([the drill](../drills/2026-12-18.md)). The next drill, with real data, is the one that tests the 2 hours. We plan to repeat it about every three months. ([Backups](../../deploy/backup.md), [restoring](../../deploy/restore.md).)
- **After a restore** we email each workspace's owners and admins to check who has access, since changes after the moment restored to, removals included, are gone. That email has no links and asks for nothing. We will never ask you to send us a sign-in code or a password.

## Who sees what

- Owners, admins and members see every page outside each person's **Private** section. Within the workspace, Private is private from owners and admins too. As the operator, we can technically reach data stored on the server and in backups, Private pages included; we access it only to run and support the service. Guests see only the pages shared with them, and never other guests. ([Who sees what](../security.md#who-sees-what).)
- **Access is checked on our server.** The app only shows what the server has already decided, and connections, sync and file requests are checked by the server. After a session ends, a device's copy of databases can keep receiving changes for up to 15 minutes, though it can't send any; page text stops at once. A column-by-column table says exactly which fields reach whom ([the table](../security.md#who-may-read-and-change-what-column-by-column)).
- **Removing access closes open pages within seconds**, and the pages leave the person's devices the next time they connect, after any changes they made offline have been sent. What a device that never connects again keeps, we can't reach; we say so plainly ([what removing access can't do](../security.md#what-removing-access-cant-do)).

## Signing in

- **No passwords.** People sign in with a one-time code by email, or with Google. A code works once, for 5 minutes (at most 10 if it's sent again), and requests and wrong guesses are limited per address and per computer.
- **Sessions last 7 days** and are never extended. Each person sees where they're signed in and can end any session; signing out deletes what the device kept, even offline. ([Signing in and sessions](../security.md#signing-in-and-sessions).)

## Files and imports

- Files are at most 25 MB, and are **checked for known malware** before they're kept, and again each night; no scanner catches malware it doesn't know yet. Only PNG, JPEG, GIF and WebP are shown in a page; everything else is only downloaded, and files are served so they can't run as our site. Imports read open formats (Markdown, CSV, HTML) into our own blocks and drop scripts, frames and the like, counting each. ([Uploads and imports](../security.md#uploads-and-imports-1).)

## AI and connected tools

- **Nothing is sent to an AI provider unless a person asks**, and only what that person can read. Owners choose where requests go: our managed AI (Anthropic, whose terms say it doesn't train on API data and deletes it within 30 days, with exceptions for policy violations), the workspace's own Anthropic or OpenAI key, or the team's own server. Members are always told which. **We don't store prompts or answers**, only usage counts for billing; changes a person chooses to apply become part of the page, like any edit. ([AI](../security.md#ai-what-is-sent-where-and-what-is-kept).)
- Tokens and connected apps act as their person, at that person's access, and stop when the person leaves. ([Tokens and MCP](../security.md#api-tokens-and-the-mcp-server), [OAuth](../security.md#connecting-ai-tools-by-oauth).)

## Payments

- Cards go to Stripe's own pages; none reaches ours. Only owners buy or change the plan. ([Payments](../security.md#payments).)

## How we checked

- **A self-review against OWASP ASVS 5.0:** Level 1 throughout and Level 2 where a mistake would leak a workspace (files, sessions, access, tokens, OAuth). By our own assessment (not audited), of 117 requirements, 93 are met, 8 partly, none not met, and 16 don't apply. The review was done with AI-assisted code reviewers and checked by us; it isn't an outside audit or a penetration test. Each partly met one has its reason in [the review](../security-review.md), with a threat model.
- **Scans:** on every pull request, secrets in the code (gitleaks) and known-vulnerable dependencies (OSV-Scanner); our container images (Trivy) when what goes into them changes; and every week, all of them again plus a web scan (ZAP) of the whole stack, built and run as staging runs it. Findings above set thresholds (for images, high and critical ones with a fix) fail the build unless listed as accepted, with a reason and a date to look again; the web scan reports but doesn't fail the build.
- **Tests for the rules** above, listed by the rule they show (from [M6's list](../design/m6-acceptance.md) on, and [M7's](../design/m7-acceptance.md)).
- Backups, the restore and the installed app on iPhone are checked by hand; those results are added to [M7's list](../design/m7-acceptance.md) as they're done.
- The code is public, so you can read any of it.

## Questions and problems

- **Security questionnaires:** our self-assessed answers to the Cloud Security Alliance's CAIQ are available on request.
- **To report a security problem:** write to security@decklepad.com. We aim to reply within 2 business days and to keep you updated while we work on it. Please don't put a problem's details in a support request or a public place.
