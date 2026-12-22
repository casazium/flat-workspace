# M2 demo: sync, accounts and permissions

The M2 demo: people sign in with an emailed code or Google, the workspace syncs between browsers and works offline, and the server decides who sees what. You play an owner, a member and a guest, and take access away from each. Everything but Google sign-in runs locally; Google is checked on staging (step 10).

Use three browser profiles, or one normal window and two private windows of different browsers, so each person has their own copy of the workspace: **Olive** (owner), **Max** (member) and **Gil** (guest).

## Set up

```bash
docker compose -f spikes/row-sync/docker-compose.yml up -d --wait postgres
pnpm --filter @workspace/db migrate
docker compose -f spikes/row-sync/docker-compose.yml up -d --wait powersync-app
pnpm --filter @workspace/sync dev       # page bodies on :4322
pnpm --filter @workspace/server dev     # API on :4323
pnpm --filter @workspace/web dev        # the app on :4320; /api, /sync and /powersync are proxied
pnpm --filter @workspace/server admin invite w_demo Demo Studio --role owner
tail -f "$(node -p 'require("os").tmpdir()')/flat-workspace-mail.log"   # sign-in codes, in development
```

Run each service in its own terminal. `admin invite` prints Olive's invite link. In development, sign-in codes go to the mail file, not to an inbox.

## Script

1. **Sign in with a code.** As Olive, open the invite link, enter an email address, copy the 8-digit code from the mail file, enter a name and choose **Join**. Make two pages, **Plans** and **Notes**, and a page inside Plans.
2. **Invite a member.** Open **Settings → Members**, set **Invite as** to *member*, choose **Make an invite link**, and open the link as Max. Max sees Olive's pages at once. Rename a page as Olive: Max's sidebar follows without a reload.
3. **Offline, then converge.** Turn off the network in both Olive's and Max's windows (developer tools, Network, Offline). Rename **Notes** in one, move a page in the other, and make a new page in each. Turn the network back on: both sidebars end up the same, and the server has every change. If both renamed the same page, the later upload's title wins in both.
4. **Private.** As Max, make a page in **Private**. Olive, the owner, never sees it: not in the sidebar, and not by opening its address.
5. **A guest.** As Olive, make an invite link on **Members** with **Invite as** set to *guest*, and open it as Gil: Gil sees no pages yet. Open Plans as Olive, choose **Share**, pick Gil with *view* access and choose **Share**. Gil sees Plans and the page inside it, and nothing else: no Notes, no **+ New page** at the top, and Olive and Max but no other guests. Gil can't type into Plans. Change Gil to *edit* in the share dialog: Gil can type now.
6. **Edit to view, mid-sentence.** As Gil, go offline and type a sentence into Plans. As Olive, change Gil back to *view*. Bring Gil back online: the page stays open, read-only, and Gil is offered the sentence to copy, which never reaches the page.
7. **A read-only link.** As Olive, open **Share** on Plans and **Make a link**. Open it in a window where nobody is signed in: the page shows, read-only and live as Olive types, with nobody's cursor or name on it. Revoke the link: the open page closes, and the link no longer opens. On **Links**, owners and admins can also turn links off for the whole workspace.
8. **Stop a share.** As Olive, stop Gil's share on Plans. Gil's open page closes, and Plans leaves Gil's sidebar. In Gil's developer tools (Application, IndexedDB), nothing of Plans is left. Do it once more with Gil's app closed: when Gil opens it, Plans is gone again.
9. **Remove a member.** As Olive, remove Max on **Members**. Max's app says they are no longer in Demo Studio, and their copy of the workspace is deleted from the device, including any page open at the time.
10. **Google, on staging.** On staging, with `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` set ([deploy/sign-in.md](../../deploy/sign-in.md)), open a fresh invite link and choose **Continue with Google**. Pick an account: the workspace opens, signed in. Sign out, and sign in again with Google on the same address: the same account and workspace open. Then check that signing in with an emailed code to the same address reaches the same account.

## What it doesn't show

- **The limits of removal** are on the [security page](../security.md): a device that never reconnects keeps what it had, removal waits for a device's unsaved changes to reach the server, and a link's viewer keeps what is already on screen.
- **Speed at size:** the 10,000-page timings are in the [spike log](../spikes/spike-b-row-sync.md), section 7.
- **Which tests show each rule:** [the acceptance list](../design/m2-acceptance.md).
