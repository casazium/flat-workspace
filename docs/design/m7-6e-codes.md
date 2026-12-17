# M7 PR 6e: sign-in codes

Status: **built**, 2026-12-17 ([decision 0095](../decisions/0095-sign-in-codes.md)); the plan was reviewed and changed for it ("The review", below). Follows [PR 6b](m7-6b-sessions.md), whose plan review found the holes this one closes before building ("The review" there), and [the security review](../security-review.md), V6.1.1.

## What was wrong

Before this, anyone who knew an address could stop codes working for it, from one computer:

1. **Each request replaces the live code.** Asking for a code for your address spoils the one in your inbox.
2. **The hourly limit counts everyone's requests.** 5 requests an hour from anywhere, and you can't get a code for the rest of the hour.
3. **3 wrong guesses from anywhere use a code up.**

Google sign-in still worked, and the limit kept it from becoming mail flooding, but locking someone out cost nothing.

## What changes

### A live code is reused

A request while the address has a live code sends that code again, instead of making a new one (Better Auth's `resendStrategy: "reuse"`). Someone else asking no longer spoils yours.

- **Reuse needs the code recoverable,** so codes are stored **encrypted**, not hashed: AES-256-GCM with a key derived from AUTH_SECRET by HKDF (label `sign-in codes`), in our own `encrypt`/`decrypt` given to Better Auth's `storeOTP`, as `v1.` and base64url of nonce, tag and ciphertext. Node's crypto only; no dependency.
- **What that costs:** someone with the database and AUTH_SECRET can read codes that are still live. AUTH_SECRET already lets its holder forge sessions outright, so it adds nothing to what they have.
- **Decrypting never throws.** Better Auth deletes a code's row before decrypting it during sign-in, so a throw would lose the code with a 500; Better Auth's own `"encrypted"` throws on a value made under another secret, which is why the code is ours. Anything that fails returns an empty string, which Better Auth reads as no code when reusing and as a wrong code when signing in.
- **Anything that won't decrypt reads as no code:** a code stored hashed before this deploys, or one encrypted under an AUTH_SECRET since rotated. A request then makes a new code. Typing that old code is answered "That code isn't right", as an expired code would be, and the person asks again. At deploy this affects only codes sent in the 5 minutes before.
- **Reuse can't keep a code alive.** Better Auth moves a reused code's end to 5 minutes after the request, so asking every few minutes would keep one code valid for ever. In the hook that mails the code, which runs after Better Auth has stored it, we clamp its end to 10 minutes after it was first made (Better Auth keeps that time through reuse and wrong guesses), and the mail says how many minutes are really left. After 10 minutes the next request makes a new code.
- **The binding to the address** isn't in the ciphertext, since Better Auth's `encrypt` is given only the code. Someone who can write to the database could move a ciphertext between rows, as they can a hash today.

### Counted per address and client

A client is its IPv4 address, or its IPv6 **/48**: Better Auth's own limits group by /64, but a server or tunnel commonly comes with a /56 or a /48, so a /64 costs an attacker nothing. Grouping coarsely has a cost: someone behind the same /48 or carrier NAT address as the person signing in shares their per-client counts. An IPv4 address written as IPv6 (`::ffff:a.b.c.d`) counts as the IPv4 address, and a client address with a zone id (`fe80::1%eth0`) is refused on every route. Behind NAT64 (`64:ff9b::/96`) many people share one client; they only meet if they sign into the same address. What's kept is an HMAC of the address and of the client, keyed from AUTH_SECRET, for an hour: an unkeyed hash of an IPv4 address can be reversed by trying them all.

| | Per address and client, an hour | Per address, an hour |
| --- | --- | --- |
| Code requests | 5 | 30 |
| Wrong codes | 6 | 30 |
| Mails of a code sent again | | 5 |
| Mails in all | | 12 |

- **Mails stay at 5 an hour per address** for a code sent again: a request over that is answered as usual but mails nothing, as the inbox has that code. New codes come at most every 10 minutes, or after 30 wrong codes, and are mailed up to 12 in all an hour. Every request's mail is counted, with or without an account, so the time to answer doesn't tell them apart.
- **A request refused by Better Auth** (its own limit, or an address it calls invalid, such as one padded with spaces) is given back.

- **Wrong codes are counted by us,** before Better Auth sees the guess: one is reserved, under the address's lock, before the sign-in is passed on, and given back unless Better Auth answered that the code was wrong (`INVALID_OTP`): on success, an expired code, Better Auth's own limit, an error or a throw. Parallel guesses can't pass the limit. Better Auth's own count per code rises to 30, so 3 wrong guesses no longer use a code up. One race is Better Auth's: a right code arriving while another guess holds the code's row is answered as wrong, and counts.
- **What's left:** an address can still be kept from signing in by code for an hour, but it now takes five IPv4 addresses or IPv6 /48s (30 wrong codes at 6 each), not one computer. That is still within reach of someone determined, and it's written down as such. Google sign-in still works. Guessing is bounded by the per-address limit: 30 tries an hour against 100 million codes, about 1 in 3 million an hour, about 1 in 380 for a year of nonstop guessing.
- **For the person:** 6 wrong codes an hour from their own computer, where before it was 3 per code and a new code after. Each refusal says when to try again, in minutes from the oldest counted try. Better Auth's own limit (3 tries and 3 requests a minute per client) answers "Please try again later" with the wait in a header; we rewrite its message to say how many seconds.

## Tests

Three suites in each file. Each fix gets a test that fails without it:

- someone else's request, from another client, sends the same code, and the first mail's code still signs in;
- a code first made over 10 minutes ago isn't reused; a reused code's end is clamped and its mail says the minutes left;
- decrypting garbage, a wrong prefix, a truncated value, non-base64, a hashed code and one encrypted under another secret all give an empty string, never a throw; signing in with a code stored hashed is a wrong code, not a 500, and a request makes a new one;
- the stored value isn't the code and doesn't contain it;
- requests: 5 from one client then 429, another client still served; 30 in all then 429; mails: the 6th request in an hour re-sending a live code mails nothing, a new code is mailed;
- wrong codes: 6 from one client then 429 before Better Auth is asked; 7 at once from one client, exactly 6 reach it; another client can still try; 30 in all then 429; a right code after 5 wrong ones signs in; the right code, an expired one, and Better Auth's own 429 don't count; reuse after 29 wrong codes, a new code after 30;
- an address in another case is counted as the same one; one padded with spaces is refused by Better Auth and counts nothing;
- clients: IPv4; IPv6 in one /48 alike and in another apart, in compressed and full forms; `::ffff:a.b.c.d` as IPv4; a zone id refused with 400;
- Better Auth's 429 message says the seconds to wait; the existing test of 3 attempts updated.

## The review

An independent review of the first draft found, and this draft takes in: the hourly mails would have risen from 5 to 30; /64s are nearly free, so the lockout cost was overstated; decrypting must never throw, since Better Auth deletes a code's row before decrypting it; deleting old codes before a request contradicted the mail's "5 minutes" and let codes be spoiled after 5 minutes, so the end is clamped instead; Better Auth's own 429 doesn't say when to try again; unkeyed hashes of client addresses can be reversed; IPv4-mapped addresses and zone ids needed handling.

Independent reviews of the built code found, and the code now takes in: counting the mail only for accounts made answers for them slower, telling them apart; a request racing a wrong code can catch Better Auth between taking the code's row and putting it back, which makes a new code (spoiling the mailed one, and sent uncapped) and can put back an end past 10 minutes, so all mails are capped at 12 an hour and the end is clamped again after every request and sign-in; a request Better Auth refused still used one of the hour's; the per-address wrong-code limit, the same-client right code and our 429 against Better Auth's were untested; and several docs still said codes were hashed with 3 tries.

## Docs

A decision record (0095) for encrypted, reused codes and the limits; security-review.md (V6.1.1, the threat model); security.md; decision 0018's settings; tasks.md.
