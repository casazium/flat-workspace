# M7 demo: plans, billing, deletion, backups and hardening

The M7 demo: a partner's workspace comped, the limits Free promises, buying a plan, managed AI on the invoice, deleting and bringing back a workspace, backups, and what the security work changed for people. You play **Olu** (owner) and **Mel** (member) in two browser profiles, and the operator in a terminal. [The acceptance list](../design/m7-acceptance.md) has the tests behind each step.

## Set up

- **Where:** steps 1 to 3 and 5 to 8 run on staging. Step 4 needs Stripe's test keys on staging (`STRIPE_*`, then `admin stripe-setup`), or locally the end-to-end stack, which has a Stripe stand-in: `pnpm --filter @workspace/web exec node e2e/stack.ts` after `vite build`, the app on <http://localhost:4321>.
- **Admin commands** run in the server's container: `docker compose exec server node apps/server/src/admin/bin.ts …`, written `admin …` below. On the local stack, run `node src/admin/bin.ts …` in `apps/server` with `NODE_ENV=development` and `DATABASE_URL` set to the stack's database (`E2E_DATABASE_URL` in `e2e/stack.ts`).
- Make two workspaces: `admin invite w_demo "Demo Studio" --role owner --uses 1` and `admin invite w_free "Free Demo" --role owner --uses 1`. Olu takes both links. In Free Demo, Olu invites Ada as *admin* and Mel as *member*.

## Script

1. **A partner's comp.** `admin plan w_demo team`: Team, comped for 12 months. As Olu, **Settings → Billing** says Demo Studio is on Team, comped until a date a year away, with no member cap, 250 GB and a year of history. `admin plan w_demo` prints the plan and the comp's end. Two weeks before that date, owners get an email; on the day it moves to Free, and nothing is deleted.
2. **Free's limits, without deleting.** In Free Demo, with Ada and Mel in, Olu's **Members** says no member seats are left and guests take none. A fourth member's link refuses them with the reason ("this workspace is on Free, which allows 3 members, and it has 3"), and a guest's link still works. **Billing** says why.
3. **History by plan.** **Billing** gives page history as 7 days in Free Demo, and a year in Demo Studio. Versions older than that are deleted the day after, and after a downgrade they're held 90 days first.
4. **Buying.** In Free Demo, Olu chooses **Upgrade to Team, $99 a month** on **Billing**, and pays on Stripe's page (the stand-in's, or Stripe's test card in test mode). Back in the app, Free Demo is on Team, and the fourth member's link now works. **Manage billing** opens Stripe's portal. Only owners see these: Ada, an admin, sees the plan on **Billing** and nothing to buy, and Mel, a member, has no **Billing**.
5. **Managed AI on the invoice.** In Free Demo, now paying, ask AI something as Mel. Olu's **AI** screen shows the month's managed AI by person, and **Billing** shows what's unbilled. The monthly limit ($50 unless set) is on the **AI** screen. On the next renewal, the invoice has a line per ended calendar month at cost plus 10%.
6. **Deleting and bringing back.** As Olu, in **Settings → General**, under **Delete this workspace**, choose **Delete Free Demo…**, type its name and **Delete the workspace**. Mel's open app loses it at once. In the terminal, `admin restore-workspace w_free` brings back the memberships the deletion removed, and no one else's; the subscription stays cancelled. Without the restore, it's purged after 30 days.
7. **Backups.** `admin backups` lists each kind's last success and failure and anything the operator would be emailed about. `admin check-files` lists files a row names that are missing, and files nothing names. After a restore, [restore.md](../../deploy/restore.md) step 6 runs `admin tell-owners --restored-to <moment>`: without `--send` it prints who'd be told and the plain-text email, with no links, asking for nothing.
8. **What security changed for people:**
   - **Sessions:** as Mel, **Settings → This device** lists where Mel is signed in; sign in in another browser and **Sign out** it from here: its open page stops within seconds.
   - **Signing out offline:** turn the network off and **Sign out**. The device is cleared at once, and the sign-in screen says the server will be told; turn the network back on and the notice goes.
   - **Malware:** upload the EICAR test file (the antivirus industry's harmless test string) to a page: it's refused as malware, and nothing is kept.
   - **A file can't run as our site:** upload an image named `notes.html`: it's shown in the page, and saving it gives `notes.html.png`.

## What it doesn't show

- The restore drill, the bucket with Object Lock, the iOS install test and a renewal and failed payment in Stripe's test mode: by hand in PR 7b, with results in [the acceptance list](../design/m7-acceptance.md).
- Sales tax, terms and a privacy policy: outside the code.
