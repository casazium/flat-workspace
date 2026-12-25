# Security

Where your team's work is kept, who can see it, and what we do to protect it. This describes how Decklepad works today, in the private beta, as far as we know. It isn't a warranty or part of any agreement. What we agree to is in the [terms](/terms), and how we handle personal data is in the [privacy notice](/privacy).

## Where your work is

- **On one server we run, in Germany,** with its database and your files on its disk. The same server also runs other services of ours, each kept apart in containers of its own. Workspaces never share a stored file.
- **Backups leave the server** encrypted, for a separate store in the United States that keeps every version for 35 days. The server's own key can't delete them.
- **We can go back to any moment in the last 14 days,** and to nightly copies for 35. Our targets, not promises: back within 2 hours of starting a restore, losing at most about 15 minutes of work. In December 2026 we rebuilt a small test copy from the backups alone. That showed the steps work, not how long a full restore takes. We plan to repeat it about every three months.

## Who can see it

- **Your team** sees every page outside each person's own **Private** section. Private pages are hidden from everyone else in the workspace, its owners included.
- **Guests** see only the pages shared with them, and never other guests.
- **Anyone with a read-only link** sees the page it was made for and the pages inside it, without an account. Private pages can't be linked, and a link can be turned off at any time.
- **We** can technically reach what is stored on the server and in its backups, Private pages included. We do so only as needed to run, secure and support the service, or when the law requires it.
- **Every request is checked on our server.** The app only shows what the server has already allowed.
- **Removing someone closes their open pages within seconds.** The pages leave their devices the next time those connect, once any changes made offline have been sent. Pictures and files a device kept for offline use can stay until the person signs out. What a device that never connects again keeps, we can't reach.

## Signing in

- **There are no passwords.** People sign in with a code sent to their email, or with Google. A code works once and for 10 minutes at most, and wrong guesses are limited.
- **A sign-in lasts 7 days.** Signing out deletes what that device kept for offline use.
- **Each person can see where they're signed in, and end any of those sign-ins.** That stops the device's access, though rows of a database can keep arriving for up to 15 minutes. It doesn't clear what the device already kept.

## Files

- Each file is checked for known malware before it's kept, and again each night. No scanner catches malware it doesn't know yet.
- Only ordinary pictures are shown in a page. Everything else is only downloaded, so a file can't run as part of our site.

## AI

- **Nothing goes to an AI unless someone asks,** and then only what that person can read.
- **Owners and admins choose where requests go:** our managed AI (Anthropic), your own Anthropic or OpenAI account, or a model on a server of your own. Everyone in the workspace is told which.
- **We don't store prompts or answers,** only who asked, when, with which model, and what it cost. A change someone applies becomes part of the page, like any edit.
- **We don't train AI models on your data.**

## Payments

Card details are entered on Stripe's own pages and never reach ours. During the beta nothing is charged.

## How we check

- **We reviewed Decklepad against OWASP's security standard** (ASVS 5.0). By our own assessment, of the 117 requirements we looked at, 93 are met, 8 partly, none not met, and 16 don't apply. AI code reviewers did the review and we checked what they found. It isn't an outside audit or a penetration test.
- **Every change is scanned** for secrets left in the code and for parts with known faults. Each week our server images are scanned too, and the app as a visitor who hasn't signed in sees it.
- **The code is public,** so your own reviewers can [read all of it](https://github.com/casazium/flat-workspace).

## Report a problem

Write to [security@decklepad.com](mailto:security@decklepad.com). We aim to reply within 2 business days, and to keep you updated while we work on it. Please don't put the details in a public place.

For a security questionnaire, or a question this page doesn't answer, write to [support@decklepad.com](mailto:support@decklepad.com).
