# 0108: Delete sign-in leftovers once nothing reads them

Status: accepted, 20 December 2026

## Context

Several sign-in records could stay indefinitely, though nothing reads them after they lapse. Better Auth deletes its own lapsed codes and rate-limit counts only when later sign-in traffic triggers its cleanup; with none, they stay. Expired sessions, our code counts for addresses that never return, and invite windows were never deleted:

- **expired sessions**, each with the IP address and browser it signed in from. The session list shows only live ones, and apps/sync accepts only live ones;
- **Better Auth's sign-in code records** (`auth.verification`), which stop working after 10 minutes at most ([decision 0095](0095-sign-in-codes.md));
- **Better Auth's rate-limit counts** (`auth.rate_limit`), keyed by client address, with windows of a minute at most;
- **our own sign-in code counts** (`app.code_request`), which count for an hour, but were deleted only when the same address asked again, so an address that never came back kept its rows;
- **invite joining windows** (`app.invite_redemption`), which last 30 minutes.

Data we don't hold can't leak, and the privacy notice can promise a time instead of "until the account is deleted".

## Decision

The daily cleanup in apps/server deletes them (`apps/server/src/leftovers.ts`). It runs at start and then every 24 hours, so each time below is a minimum, and a row can last up to a day longer:

| What | Deleted |
| --- | --- |
| Expired sessions | 30 days after they expired |
| Sign-in code records | A day after they expired |
| Rate-limit counts, ours and Better Auth's | A day after their last request |
| Invite joining windows | 30 days after they closed |

The keeps are well past every window that reads these rows, so nothing live is touched: no one is signed out, no code stops early, no limit resets early. The 30 days on sessions keep a recent sign-in's address and browser for support, such as "was that sign-in last week mine?".

Not changed: what is recorded while a session is live (the session list needs its browser, and its address helps support), the server log, and every other retention, which already had its own cleanup.

## Consequences

- The privacy notice (decision 0107) states the times: sessions about 30 days after expiry, codes and rate-limit records within two days.
- Nothing to migrate: the first nightly run after deploy deletes the backlog. Backups keep what they already hold until they expire.
