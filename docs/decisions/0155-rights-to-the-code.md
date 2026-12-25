# 0155: The code is public to read, with all rights reserved

- Status: accepted
- Date: 2026-12-25
- Evidence: `LICENSE`, `CONTRIBUTING.md`, `README.md`, `"license": "UNLICENSED"` in every `package.json`

## Context

The repository has been public since 2026-12-10, so that its checks run for free. It didn't say who owns the code or what others may do with it. Without a license nobody has general permission to use it, but nothing said so, and "public" is easily taken for "open source".

The owner decided on 2026-12-25 to keep it public for now, and asked for whatever would help protect the rights to it.

## Decision

1. **`LICENSE` reserves all rights** and says what is allowed: reading the code, reviewing its security, and what GitHub's terms let anyone do with a public repository. Reviewing is named because our security page invites customers to do it. It covers the code only: the terms still forbid probing the service without permission. Running the code isn't allowed either, even for a review; whoever needs that can ask.
2. **The owner is named as Bob Casazza, doing business as Casazium.** Casazium is a trade name, which can't own anything itself.
3. **Other people's work keeps its own license.** The file names the font, and the tables and test data made from Unicode's, that are kept in the repository.
4. **No code from outside.** `CONTRIBUTING.md` says so and points to the addresses for faults and security problems. Taking a contribution would need a written agreement first.
5. **Every package says `UNLICENSED`,** npm's word for a package others get no right to use; `LICENSE` has the exact terms. It isn't the Unlicense, an open license on our allowed list for dependencies.

## Not chosen

- **An open source license,** such as MIT or AGPL. It would let others run Decklepad as their own service. It can be chosen later; it can't be taken back for code already given out under it.
- **A source-available license,** such as BUSL or FSL. These give permission to use the code with limits. We have no reason to give that yet.

## Limits

- **GitHub's terms give some rights we can't withhold here.** Its users may view and fork a public repository, and GitHub may use the content, including to train AI. Making the repository private later doesn't undo forks or copies already made.
- **The copyright isn't registered.** In the US, a work made there has to be registered before suing over it (17 USC 411). Registering within three months of first publication keeps the most remedies (17 USC 412). If going public on 2026-12-10 counts as publication, which isn't certain, that is about 2027-03-10.
- It doesn't stop copying. It makes our position plain if we ever ask someone to stop.
- Much of the code was written with AI. How far copyright covers such work is unsettled.
- This isn't legal advice, and no lawyer has read it.

## When to look again

- **A company is formed.** The code and the name are signed over to it in writing, and this file, the terms (which name Casazium) and the privacy notice (which says it's a sole proprietorship) change with it.
- **The repository becomes private.** The security page's line about public code changes too.
- **The first outside contribution we want.**
