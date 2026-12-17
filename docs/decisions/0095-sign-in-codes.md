# 0095: Sign-in codes reused, encrypted, and counted per client

- Status: accepted
- Date: 2026-12-17
- Evidence: `apps/server/src/codes.ts`, `apps/server/src/better-auth.ts` (the email-code plugin's settings and its send hook), `apps/server/src/app.ts` (the auth routes' handler), `packages/db/migrations/0040_code_limits.sql`; tests `apps/server/src/codes.test.ts`
- Plan: [M7 PR 6e](../design/m7-6e-codes.md), from [the security review](../security-review.md), V6.1.1.

## Context

Anyone who knew an address could stop codes working for it from one computer ([security review](../security-review.md), the threat model). Each request replaced the live code, the hourly limit counted everyone's requests together, and 3 wrong tries from anywhere used a code up. [Decision 0018](0018-m2-dependencies-and-providers.md) set these up: 8 digits, 5 minutes, 3 tries, stored hashed, 5 requests an hour per address.

## Decision

**A live code is sent again rather than replaced** (Better Auth's `resendStrategy: "reuse"`), so someone else's request doesn't spoil the one in your inbox.

**Codes are stored encrypted, by our own code.** Reuse needs a code recoverable, so it can't be hashed:
- AES-256-GCM, with a key derived from AUTH_SECRET by HKDF (label `sign-in codes`) and a random 96-bit nonce per code, stored as `v1.` and base64url of nonce, tag and ciphertext. Node's crypto, no dependency.
- Better Auth has an `"encrypted"` option, but it throws on a value it can't decrypt. During sign-in Better Auth deletes a code's row before decrypting it, so a throw would lose the code with a 500. Ours returns an empty string for anything it can't read, which Better Auth takes as no code to send again and as a wrong code to sign in with. That covers codes stored hashed before this, and codes made under an AUTH_SECRET since rotated: the person asks again and gets a new one.
- Someone with the database and AUTH_SECRET can read codes that are still live. AUTH_SECRET already lets its holder forge sessions, so this adds nothing. The ciphertext isn't bound to its address, since Better Auth's `encrypt` gets only the code; someone who can write to the database could move it between rows, as they could a hash.

**A code works at most 10 minutes after it was made.** Better Auth moves a code sent again to end 5 minutes later, which would let anyone keep one code alive by asking every few minutes. The hook that mails the code clamps its end, and the mail says the minutes really left. The route clamps it again after every request and sign-in, since Better Auth can put a row back with an end it moved (below).

**Requests, wrong codes and mails are counted per address and client,** for an hour, in `app.code_request`, keeping only HMACs (keyed from AUTH_SECRET) of the address, the client and a mailed code:

| | Per address and client | Per address |
| --- | --- | --- |
| Code requests | 5 | 30 |
| Wrong codes | 6 | 30 |
| Mails of a code sent again | | 5 |
| Mails in all, new codes included | | 12 |

- A client is an IPv4 address, or an IPv6 address's /48, not its /64: a server or tunnel commonly comes with a /56 or a /48. The cost: someone behind the same /48 or carrier NAT address as the person signing in shares their per-client counts. An IPv4 address written as IPv6 counts as itself, and a client address with a zone id is refused on every route.
- A wrong code is held before Better Auth checks the code, under the address's lock, and given back unless Better Auth answered that it was wrong (`INVALID_OTP`). Better Auth's own count per code rises to 30, so 3 tries no longer use a code up.
- A code sent again isn't mailed over 5 mails an hour, since the inbox has it; new codes are mailed up to 12 in all. Every request's mail is counted, account or not, so the time to answer reveals nothing.
- A request Better Auth refuses (its own limit, or an address it calls invalid) is given back.
- Refusals say how many minutes to wait, with `Retry-After`. Better Auth's own per-client limit (3 code sign-ins and 3 code requests a minute) answers "try again later"; we rewrite its message with the seconds from its header.

## Consequences

- **Locking someone out of codes for an hour** now takes five IPv4 addresses or IPv6 /48s, not one computer. That is still within reach of someone determined. Google sign-in still works.
- **Guessing** is bounded by 30 wrong codes an hour per address: against 100 million codes, about 1 in 3 million an hour, and about 1 in 380 for a year of nonstop guessing. Decision 0018 allowed 15 an hour (5 requests of 3 tries), about 1 in 760 a year; we accept twice that for making a lockout cost five clients instead of one.
- **Mail to one address** stays bounded at 12 an hour.
- **The person** gets 6 wrong codes an hour from their own computer, where before it was 3 per code and then a new code.
- **At deploy,** a code mailed in the 5 minutes before is answered as wrong; asking again sends a new one. Rotating AUTH_SECRET does the same to live codes.
- **Two races are Better Auth's.** A right code arriving while another try holds the code's row is answered as wrong, and counts as one. A request arriving then finds no code and makes a new one, so the mailed code stops working; Better Auth keeps the new row when it puts the old one back. Timing that is hard, and each attempt costs a request and a wrong code, but someone determined can spoil codes this way within the limits.
- **Better Auth's settings now differ from 0018** on four counts: `allowedAttempts` 30, `resendStrategy: "reuse"`, `storeOTP` our own encrypt and decrypt, and the send hook's clamp. A Better Auth upgrade must keep custom `storeOTP` working, with decrypt called after the row is consumed; `codes.test.ts` fails if it doesn't.
