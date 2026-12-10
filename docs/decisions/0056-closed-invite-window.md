# 0056: The invite page checks its joining window before asking for a code

- Status: accepted
- Date: 2026-12-10
- Evidence: `apps/web/src/workspace/InvitePage.tsx` (`openWindow`), `SignIn.tsx` (`beforeCode`, `noCodeHint`) and their tests; the first staging deploy

## Context

Opening an invite link gives the browser a joining window of 30 minutes (`REDEMPTION_MINUTES`, decision 0018). While it is open, the server mails a code to a new address. Once it has closed, the server mails nothing, and answers exactly as if it had, so the code form can't be used to learn which addresses have accounts.

On staging, the product owner asked for codes from an invite page several times and none arrived. Nothing reached Postmark, nothing was logged, and the screen said a code was on its way. The silence is right on the sign-in screen, but on the invite page it only hid a closed window from the one person who could fix it by opening the link again.

## Options

| Option | For | Against |
| --- | --- | --- |
| The server refuses a code request whose invite cookie names a closed window | One place | The cookie expires with the window, so the common case sends no cookie at all; and answering differently by cookie state needs care not to reveal accounts |
| **The invite page asks `GET /api/invites/pending` before each code request** | The endpoint exists; it answers about the browser's invite, never about an address, so nothing about accounts is revealed; works when the cookie is gone | One more request per code |
| Leave it, and explain in the copy only | No code | Still silent |

## Decision

- `SignIn` takes `beforeCode`, run before each code request and resend; a throw is shown and nothing is requested. The invite page passes `openWindow`, which turns a 403 from `/api/invites/pending` into "This invite has run out in this browser, so no code would be sent. Open the invite link again, then ask for a code." Other failures are left to the code request to report.
- After a code is requested, both screens say what to do if none comes: the sign-in screen points to spam and to the invite link; the invite page points to spam and to sending a new code.
- The server is unchanged.

## Consequences

- A closed window is explained before any code is asked for, including after signing out of another account on the invite page.
- A delivered code that lands in spam is still invisible to us; the hint covers it.
