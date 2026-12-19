# 0103: PowerSync without its shared worker on iPhones and iPads, and a tap that opens a cell

- Status: accepted
- Date: 2026-12-19
- Evidence: `apps/web/src/rows/browser.ts` (`appleTouch`, `powerSyncOptions`) and its tests in `browser.test.ts`; `apps/web/src/database/DatabaseTable.tsx` (`pick`) and the tapping tests in `DatabaseTable.test.tsx`.
- Found in: [the devices across a restore](../drills/2026-12-19-devices.md#found).

## Context

- **The installed app on an iPhone sent its offline row changes only after a restart.** Back online after airplane mode, it never connected to PowerSync, and its own queue never answered ("Looking…" under "Waiting to be sent"). Page text, which doesn't go through PowerSync, was sent. Closing and reopening the app sent the rows at once.
- **That iPhone ran PowerSync in its multi-tab mode.** By default `@powersync/web` puts the database and the sync stream in one shared worker for all of a browser's tabs, and turns that off on iOS, Android and Safari, which it detects by "iPhone", "iPad", "iPod" or "Android" in the user agent, or by `window.safari`. The phone was sending a Mac's user agent: its sessions list called it "Safari on macOS". iPads send one by default, and so does an iPhone asked for the desktop site. iOS's Safari has no `window.safari`. So the phone got the shared worker.
- **A shared worker is what PowerSync itself avoids on iOS.** WebKit may suspend it while the app is in the background or the phone is locked, or it may wait on a suspended page; either way, the page keeps waiting on a worker that no longer answers, and every query and the sync stream hang until the page is reloaded. That's what the phone showed. We couldn't reproduce the suspension on a desktop (Playwright's WebKit doesn't suspend workers), so the cause rests on the phone's user agent and on PowerSync's code.
- **On a phone, a single tap on a database cell only selected it.** Typing in it needed a double tap, and a double tap on iOS can zoom the page instead.

## Decision

- **We pass `enableMultiTabs: false` on Apple touch devices,** found by name as PowerSync finds them (it also checks for Android and `window.safari`, which we leave to it), plus a "Macintosh" user agent with more than one touch point. No Mac has a touch screen. Elsewhere we leave PowerSync's own choice alone.
- **Each tab then has its own database worker, and one tab at a time syncs for all of them,** holding a browser lock and passing its status to the others, as PowerSync already does on an iPhone that says it's one. The installed app is a single tab. Several Safari tabs of the app on one iPad get what an iPhone that names itself has always had: PowerSync's own setting for iOS, including that a suspended tab holding the lock could hold up the others' sync.
- **A tap with a finger or a pen opens a cell, or a row's name, for typing,** as a double click does with a mouse. A mouse click still only selects, so keyboard and mouse use doesn't change. A tap on a control inside the cell (Open, ×, the drag handle) does only what that control does. A checkbox toggles with one click or tap, as before. Viewers' taps open nothing.

## Consequences

- If a later `@powersync/web` detects iPads itself, `appleTouch` does no harm. It can go once PowerSync's own check covers a "Macintosh" with touch.
- Checked on the phone itself on 19 December 2026: a row added in airplane mode reached the browser after the phone was locked, unlocked and back online with the app left open, and a single tap opened a cell for typing ([the record](../drills/2026-12-19-devices.md#the-fix-on-the-phone)).
