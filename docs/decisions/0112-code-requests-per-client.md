# 0112: Codes to people joining, counted per client

Status: accepted, 20 December 2026

## Context

Sign-in codes are counted per address, and per client for each address ([decision 0095](0095-sign-in-codes.md)), so no one computer can keep a person from signing in. A code is mailed to an account's address, or to any address while an invite is being redeemed. Nothing counted how many different addresses one client had codes mailed to, so anyone holding an invite link could have the server mail codes to as many addresses as they liked, using its mail sender and its reputation.

## Decision

- While an invite is being redeemed, one client (an IPv4 address, or an IPv6 /48, as before) may have codes mailed to at most 30 addresses an hour (`INVITEES_PER_CLIENT`).
- Every address asked for takes a place, an account's too. Past 30, a code for a new address without an account is made but not mailed. An account's address is always mailed, within the per-address limits, so no one can use this to keep a member from signing in.
- Because accounts take places like anyone else, whether a later address is mailed says nothing about whether an earlier one had an account. The answer is the same 200 either way, and both kinds of address cause the same reads and writes.
- An address counted from a client this hour is mailed again within the per-address limits without taking another place. Its place frees an hour after it was first counted.
- Requests without an invite are unchanged: codes go only to accounts.
- The count happens where the code is mailed (`sendVerificationOTP`), under a lock on the client. The rows it writes (kind `invitee`) are deleted only by the count itself, a few at a time, skipping rows another request holds. The per-address limits delete only their own kinds of rows, so the two never wait on the same rows. Migration 0046 adds the kind and indexes `app.code_request` by client.

## Consequences

- If more than 30 people join from one address within an hour, the 31st without an account gets no code until a place frees, and isn't told why. Invites are rarely redeemed that way, and Google sign-in isn't counted.
- Anyone else holding an invite on the same address, carrier NAT or IPv6 /48 can use up the places on purpose, keeping new people there from joining by code for an hour. Members aren't affected, and revoking the invite stops it.
- Someone with many addresses of their own (a botnet, a cloud provider's range) still gets 30 an hour from each. That's no worse than before, and each address costs them something.
