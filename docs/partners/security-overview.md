# Security overview for partners

Two pages for the people who review us for your team. Each point links to the longer answer in [our security page](../security.md), and the [security review](../security-review.md) has the evidence: the tests and files behind each claim. Written for the private beta, December 2026.

## Where your data lives

- **One server we run**, with its database (Postgres) and your files on its disk. Files are kept by content hash, in a folder per workspace; workspaces never share a stored file.
- **Backups leave the server**, encrypted, to a separate bucket set to keep every version for 35 days, so the server's own key can't empty it (Object Lock, checked against the real bucket on 18 December 2026). The database can be brought back to any moment in the last 14 days, and from nightly copies for 35. Our targets: back within 2 hours of a failure, losing under 15 minutes of work. The first full restore onto a fresh server, on 18 December 2026, met both targets ([the drill](../drills/2026-12-18.md)); it is repeated every three months. ([Backups](../../deploy/backup.md), [restoring](../../deploy/restore.md).)
- **After a restore** we email each workspace's owners and admins to check who has access, since changes after the moment restored to, removals included, are gone. That email has no links and asks for nothing. We never ask for a sign-in code or a password by email.

## Who sees what

- Owners, admins and members see every page outside each person's **Private** section. Private is private from owners and admins too. Guests see only the pages shared with them, and never other guests. ([Who sees what](../security.md#who-sees-what).)
- **Every check is on our server.** The app only shows what the server has already decided, and every connection, sync and file request is checked as it happens. A column-by-column table says exactly which fields reach whom ([the table](../security.md#who-may-read-and-change-what-column-by-column)).
- **Removing access takes effect at once:** open pages close, and the pages leave the person's devices the next time they connect. What a device that never connects again keeps, we can't reach; we say so plainly ([what removing access can't do](../security.md#what-removing-access-cant-do)).

## Signing in

- **No passwords.** People sign in with a one-time code by email, or with Google. A code works once, for 5 minutes, and requests and wrong guesses are limited per address and per computer.
- **Sessions last 7 days** and are never extended. Each person sees where they're signed in and can end any session; signing out deletes what the device kept, even offline. ([Signing in and sessions](../security.md#signing-in-and-sessions).)

## Files and imports

- Files are at most 25 MB, and **every file is checked for known malware** before it's kept, and again each night. Only PNG, JPEG, GIF and WebP are shown in a page; everything else is only downloaded, so an uploaded file can't run as our site. Imports read open formats (Markdown, CSV, HTML) into our own blocks and drop scripts, frames and the like, counting each. ([Uploads and imports](../security.md#uploads-and-imports-1).)

## AI and connected tools

- **Nothing is sent to an AI provider unless a person asks**, and only what that person can read. Owners choose where requests go: our managed AI (Anthropic, which doesn't train on API data), the workspace's own key, or the team's own server. Members are always told which. **We keep no prompts or answers**, only usage counts for billing. ([AI](../security.md#ai-what-is-sent-where-and-what-is-kept).)
- Tokens and connected apps act as their person, at that person's access, and stop when the person leaves. ([Tokens and MCP](../security.md#api-tokens-and-the-mcp-server), [OAuth](../security.md#connecting-ai-tools-by-oauth).)

## Payments

- Cards go to Stripe's own pages; none reaches ours. Only owners buy or change the plan. ([Payments](../security.md#payments).)

## How we checked

- **A self-review against OWASP ASVS 5.0:** Level 1 throughout and Level 2 where a mistake would leak a workspace (files, sessions, access, tokens, OAuth). Of 117 requirements, 93 are met, 8 partly, none not met, and 16 don't apply. Each partly met one has its reason in [the review](../security-review.md), with a threat model.
- **Scans:** on every pull request, secrets in the code (gitleaks) and known-vulnerable dependencies (OSV-Scanner); our container images (Trivy) when what goes into them changes; and every week, all of them again plus a web scan (ZAP) of the whole stack, built and run as staging runs it. A finding fails the build unless it's listed as accepted, with a reason.
- **Tests for the rules** above, listed by the rule they show (from [M6's list](../design/m6-acceptance.md) on, and [M7's](../design/m7-acceptance.md)).
- Backups, the restore and the installed app on iPhone are checked by hand; those results are added to [M7's list](../design/m7-acceptance.md) as they're done.
- The code is public, so you can read any of it.

## Questions and problems

- **Security questionnaires:** our answers to the Cloud Security Alliance's CAIQ are being written for the beta; ask us for them.
- **To report a security problem:** write to security@decklepad.com. We answer within 2 business days, and keep you told until it's fixed. Please don't put a problem's details in a support request or a public place.
