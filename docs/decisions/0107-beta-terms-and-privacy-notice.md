# 0107: Beta terms and a privacy notice, accepted in the app

- Status: accepted
- Date: 2026-12-19
- Evidence:
  - `apps/web/src/legal/` (`terms.md`, `privacy.md`, `LegalPage.tsx`, `markdown.tsx`, `TermsCheckbox.tsx`, `TermsGate.tsx`) and their tests;
  - `packages/schema/src/terms.ts` (`TERMS_VERSION`) and `terms.test.ts`;
  - `apps/server/src/terms.ts`, and the `/api/invites/redeem`, `/api/account` and `/api/terms/accept` routes in `app.ts`;
  - `packages/db/migrations/0044_terms_acceptance.sql`;
  - tests in `accounts.test.ts`, `InvitePage.test.tsx`, `Workspace.test.tsx` and `LegalPage.test.tsx`.

## Context

The private beta had no terms and no privacy notice, and Decklepad is run by one person. Terms that partners accept are what disclaim warranties, limit liability and make partners responsible for their own content. A notice that sits unaccepted does none of that. A privacy notice is also expected wherever a service collects personal data (for example, California's CalOPPA). The owner chose terms accepted in the app, so that every person who joins, and every partner who joins later, accepts them, and each acceptance is recorded.

The owner wrote both texts without a lawyer. They aren't legal advice, and nothing in the code depends on their wording.

## Decision

- **Two public pages.** The terms are at `/terms` and the privacy notice at `/privacy`. Both are rendered from Markdown files in `apps/web/src/legal/`. Anyone can read them without signing in, and they open no socket.
  - The renderer is about 150 lines of our own. It handles only the forms the documents use: headings, paragraphs, lists, tables, bold, italic and links.
  - It never writes HTML.
  - It links only to our own paths, `mailto:` and `https:`.
  - No new dependency.
- **One version.** `TERMS_VERSION` (`@workspace/schema/terms`) is the terms' "last updated" date, for example `2026-12-20`. A test fails if the date in `terms.md` or `privacy.md` and the constant disagree, and if either document still holds a placeholder or a note to the owner. Changing the terms means a new date, and everyone is asked again.
- **Accepted when joining.**
  - The invite's confirm step shows "I agree to the beta terms and the privacy notice", with links that open in a new tab, whenever the account hasn't accepted the version in force.
  - The join sends that version.
  - The server refuses a join without it: 428 if nothing was sent and nothing was accepted before, 409 for another version, 400 for one that isn't a date.
  - Someone who signs in with a name and has already accepted still joins at once, as before.
  - If the server asks for the terms anyway (428: a new version since the account was read), the invite page shows the checkbox instead of refusing the invite.
- **Asked again before a workspace opens.** `GET /api/account` says `termsAccepted`. If it's false, the app shows "Before you continue" and opens nothing until they accept (`POST /api/terms/accept`). They can instead sign out, which clears what the device kept of theirs as any sign-out does, or delete their account. This covers everyone who joined before the terms existed, and everyone once a new version replaces them. An earlier server doesn't say, and the app then asks nothing.
- **The record.** `meta.terms_acceptance` holds one row per account and version, with the time of acceptance. Accepting again keeps the first time. Rows go with the account when it's deleted, like the rest of its data. No IP address or other detail is kept with the acceptance. The privacy notice lists the record and says it goes with the account.

## Consequences

- **The check isn't on every route.** The gate in the app is a question, not a lock: the API and sync check access as before, not acceptance. Only joining checks acceptance on the server. Everyone already in a workspace is asked at their next visit. Someone using only an API token or an AI tool isn't asked until they next open the app, and the OAuth consent screen (`/oauth/authorize`) doesn't ask either.
- **Who agrees.** The terms bind "the organization that accepts them", and say that whoever accepts confirms the authority to bind it. For members other than the partner's decision-maker, the checkbox records their own agreement. A partner who needs a countersigned agreement can still have one; the terms say a signed agreement wins.
- **Changing the wording** without changing what's promised (a typo, a provider renamed) can keep the date. Anything material needs a new date, an email to owners at least 14 days before (terms 14.1), and a new acceptance from everyone.
- **The texts are kept outside the repo** too, with the owner's notes. `terms.md` and `privacy.md` are those texts without the notes. The two must be changed together.
