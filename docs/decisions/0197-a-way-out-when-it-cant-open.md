# 0197: A way out when the workspace can't open

- Status: accepted
- Date: 2026-12-31
- Adds to: [0072](0072-favorites-and-installed-app.md) (the installed app)
- Evidence: `apps/web/src/workspace/CantOpen.test.tsx`; "can't open" in `apps/web/e2e/offline.spec.ts`

## What went wrong

Seen on an iPhone, in the installed app, signed out and with no network: "Can't load the workspace – can't reach the server". With the network back, it stayed. There was no button, and an installed app has no reload button either, so the only way on was to close the app and open it again.

## Decision

1. **The screen says what is the matter.** With no answer from the server: that it can't be reached, that no pages are saved on this device to show without it, and to check the connection. It doesn't say "you're signed out", which the device can't know.
2. **There is always a "Try again" button.**
3. **Where waiting can help, the app also tries by itself:** when the device is online again, when the app is looked at again, and every half minute while it is in sight. That is where the server gave no answer or failed (500 and up). A page that isn't the server's, such as one a hotel's network puts in front, counts as no answer. A refusal is left to the person.
4. **The screen stays while it tries,** rather than going back to "Loading…" each time. Under the button it says "Trying…", then "Still can't open."; the app's own tries say nothing, or a screen reader would speak every half minute.
5. **A copy on the device that can't be read is said too.** Before, the app stayed at "Loading…" for good.

## Known limits

- A first load whose request never ends stays at "Loading…" until the browser gives up on it. A later try that never ends holds back the half-minute tries, but not the button, nor the one made when the device is online again.
- With pages saved on the device, a server that answers with a failure still shows this screen rather than those pages.
- A session ends 7 days after signing in, however much the app is used. The next time it connects after that, the pages saved on the device go, but for work not yet sent ([security.md](../security.md)). Opened offline after that, it shows this screen.
