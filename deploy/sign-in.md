# Sign-in, email and Slack on staging

People sign in with a code mailed by Postmark, or with Google (docs/design/m2-sync.md, "Accounts and tokens"; decision 0018). This page sets up both for a staging environment, and email and Slack messages about unread notifications, on either host:
- [deploy/staging](staging/README.md): the settings go in `.env`;
- [deploy/coolify](coolify/README.md): the settings go under the resource's **Environment Variables**.

Below, `staging.example.com` stands for your site's address, and `example.com` for the domain mail is sent from.

## Postmark: sign-in codes

Without Postmark, sign-in mail is off. Code requests are answered "sign-in by code isn't set up", and only Google sign-in works.

1. **Create a server.** In Postmark, create a server for this environment. Sign-in codes go through the **Default Transactional Stream** (ID `outbound`), which can't be archived; the broadcast and inbound streams go unused.
   - In the server's **Settings** tab, turn **SMTP** off: the server sends only through Postmark's HTTP API. Leave open and link tracking off.
   - Retention is not a server setting. Postmark keeps message bodies 45 days unless the account has the retention add-on, which allows 7 (decision 0018). Production needs the add-on; staging can do without it.
   - Under **API Tokens**, copy the **Server API token** straight into the host's settings. If it is ever shown in a screenshot or a chat, generate a new one and delete the old.
   - New accounts start in **test mode**, which sends only to addresses on a verified domain. Request approval (step 5) before inviting anyone.
2. **Verify the sending domain.** Under **Sender Signatures**, add the domain, for example `example.com`. Postmark shows two DNS records; add both at your DNS host:
   - a `TXT` record for DKIM, named like `20261207._domainkey`;
   - a `CNAME` for the Return-Path, `pm-bounces` → `pm.mtasv.net`. This is what makes SPF pass and align, so no `include:` is needed in the domain's SPF record.

   Wait until Postmark shows both as verified.
3. **Add a DMARC record**, if the domain has none: a `TXT` record named `_dmarc` with the value `v=DMARC1; p=none; rua=mailto:dmarc@example.com`. Start with `p=none`, and tighten it to `quarantine` once reports show only Postmark and your other senders passing.
4. **Set the settings, then redeploy:**
   - `POSTMARK_SERVER_TOKEN`: the server API token;
   - `MAIL_FROM`: an address on the verified domain, with the product's name as the sender's name, for example `Decklepad <signin@example.com>` ([decision 0091](../docs/decisions/0091-product-name.md)).
5. **Request approval** from the Postmark dashboard. Describe the mail as it is: one-time sign-in codes, sent only to people with an account or an invite when they ask for one, and emails telling a workspace's members of comments and mentions they haven't read, each with an unsubscribe link; no marketing mail, and tracking off.

If the domain is on Cloudflare, every record here must be **DNS only**: a proxied `pm-bounces` CNAME never verifies. In Cloudflare's **Name** field, type only the part before the domain, for example `pm-bounces`. A domain that receives no mail can also publish `v=spf1 -all` at its root; it doesn't affect Postmark, whose SPF check is on `pm-bounces`.

**Check it:**
1. Ask for a sign-in code with an address that has an account, or while joining by invite. The code should arrive within a few seconds.
2. Send codes to a Gmail inbox and a Microsoft 365 one (decision 0018). Neither should land in spam.
   - In Gmail, open the message's menu and choose **Show original**. SPF, DKIM and DMARC should all say `PASS`.
   - In Outlook, open the message's headers. `Authentication-Results` should show `spf=pass`, `dkim=pass` and `dmarc=pass`.
3. Ask for a code for an address with no account and no invite. The screen should look the same, and no mail should arrive. Postmark's **Activity** should show no message to that address.

## Postmark: notification email

People are emailed about mentions, replies and comments they haven't read after 10 minutes (decision 0067). It needs the Postmark setup above and a stream of its own, so that nothing that happens to it can hold up sign-in codes. Without the setting, the server sends none and says so in its log as it starts.

1. In the Postmark server, under **Message Streams**, create a **Transactional** stream, for example with the ID `notifications`. Not a broadcast stream: those are for newsletters, and add their own unsubscribe link. Leave open and link tracking off.
2. Set `POSTMARK_NOTIFICATION_STREAM` to that ID, then redeploy. The server refuses to start with `outbound`.

**Check it:**
1. As one person, mention another in a comment. Leave it unread for 11 minutes. One email should arrive, and no second one.
2. Open its link. It should open the thread, and the inbox should count nothing unread.
3. In Gmail, the message should show **Unsubscribe** beside the sender. Choose it, or use the link at the end of the email. The checkbox in the person's inbox should turn off.

Changing `AUTH_SECRET` breaks the unsubscribe links in emails already sent.

## Email limits and refused codes

Providers stop sending, or charge more, past a number of emails. A sign-in code the provider refuses is told to nobody who asked for it: the screen says one is on its way for every address. So the server counts what it sends ([decision 0139](../docs/decisions/0139-email-limit.md)).

| Setting | What it does |
| --- | --- |
| `MAIL_LIMIT` | This server's limit, such as `100/month` or `100/day`. Empty: no limit |
| `MAIL_LIMIT_RESETS_ON` | For a monthly limit: the day of the month the provider's count starts again, such as `15`. Set it if you can find it in the provider's billing page |
| `MAIL_HOLD_NOTIFICATIONS` | `on` when empty: at 80% of the limit, notification emails wait and sign-in codes still go. Set `off` on a plan that charges for extra emails instead of stopping |
| `MAIL_ALERT_EMAIL` | Who is told, and who is emailed when sync stops ([production.md](production.md#when-sync-has-stopped)). Use an address you sign in with, and they are told in the app too. Empty: `BACKUP_ALERT_EMAIL` |

- **Told at 70% of the limit,** when notifications start to wait, and when it is reached: once each in a day or month of the limit, then weekly while it lasts. A refused code is told of within 5 minutes, at most once a day by email.
- **Share one provider account's limit out.** Postmark counts all its servers together, so give each environment a part: `40/month` for staging and `60/month` for production, say.
- **The count starts when this is deployed,** so it doesn't know of emails sent before, nor of any sent outside the app. Compare it with the provider's own count now and then.
- **Without `MAIL_LIMIT_RESETS_ON`, a month is the last 32 days.** That warns early rather than late, but it doesn't know when the provider starts again. **Notification emails that wait can then stay held for weeks after the provider would take them.** Setting the day avoids that; so does raising `MAIL_LIMIT` or turning the hold off.
- **A notification that waits a day isn't emailed at all.** It stays in the person's inbox in the app.

If a code is refused, look at the provider's activity page. The usual reasons are the limit, an account not yet approved, and a changed token.

## Slack

An owner or admin can connect their workspace to a Slack team, and people then get a direct message about what they haven't read after 10 minutes (decision 0069). It needs a Slack app of ours, one for each environment. Without it, nobody is offered Slack.

1. **Create the app.** On <https://api.slack.com/apps>, choose **Create New App**, then **From a manifest**, and pick the Slack team that will own it. Paste [slack/manifest.json](slack/manifest.json), with your own address in `redirect_urls`: `PUBLIC_URL` followed by `/api/slack/callback`, exactly. Change the name if you like. Leave token rotation off: the server refuses tokens that expire.
2. **Let other teams use it,** if they will: under **Manage Distribution**, activate public distribution. Without it, only the team that owns the app can connect. It doesn't list the app anywhere.
3. **Make a key** to encrypt the tokens with, and keep a copy where you keep the other secrets:

   ```bash
   openssl rand -base64 32
   ```

4. **Set the settings, then redeploy.** The server refuses to start with only some of them:
   - `SLACK_CLIENT_ID` and `SLACK_CLIENT_SECRET`: from the app's **Basic Information**;
   - `SLACK_TOKEN_KEY`: the key from step 3. Changing it later breaks every connection until it is made again.

**Check it by hand.** The tests use a stand-in for Slack, so this is the only check of the real one:
1. As an owner, choose **Connect Slack** on **Members**. Slack should name the app and ask for three things: to send messages, to see people, and to see their email addresses. Choose **Allow**. You should come back to **Members**, connected to your team.
2. Choose **Connect another Slack team instead** and **Cancel** at Slack. It should say the request was turned down, and stay connected as before.
3. As someone else whose address is in that Slack, get mentioned and leave it unread for 11 minutes. One direct message should arrive, and no second one. Its link should open the page or thread.
4. Mention someone on a page titled `<!channel> *hi*`. The message should show exactly that, and ping nobody.
5. In Slack, remove the app from the team, then mention someone again. After 10 minutes, **Members** should say the team no longer lets this app send messages. Connect it again.
6. Choose **Disconnect**. The choice should go from everyone's inbox.
7. In Postgres, `SELECT workspace_id, team_name, encode(token, 'escape') FROM app.slack_install` should show no `xoxb`.

If Slack shows `bad_redirect_uri`, the address in the app doesn't match `PUBLIC_URL` plus `/api/slack/callback`.

## AI

Members can ask AI to rewrite, shorten, fix, summarize, translate or continue text they select (decisions 0077 to 0079). Each workspace's owners and admins choose where requests go: managed AI on our Anthropic account, the workspace's own Anthropic or OpenAI key, or an OpenAI-compatible endpoint they run. Every setting below is optional.

- `AI_ANTHROPIC_KEY`: our Anthropic API key, from the Claude Console, for managed AI. Without it, workspaces aren't offered managed AI. Give it a spending limit in the Console too.
- `AI_KEY_KEY`: a key to seal workspaces' own provider keys with, made with `openssl rand -base64 32` and kept with the other secrets. Without it, workspaces can't save a key of their own. Changing it later makes every saved key unreadable: admins must save theirs again.
- `AI_WORKSPACE_MONTHLY_CAP`: the most managed AI we pay for may charge a workspace in a month (comped workspaces, and plans set by hand), in dollars; 10 when empty. Admins may set lower caps, never higher.
- `AI_MONTHLY_BUDGET`: the most managed AI may spend on the whole server in a month, billed or not, in dollars; no limit when empty. Keep it below the Anthropic account's own limit.
- `AI_COMP_MONTHLY_BUDGET`: the most the managed AI we pay for may spend on the whole server in a month, in dollars; no limit when empty. Comped partners can't use up what paying workspaces need.
- `AI_PAID_DEFAULT_CAP` and `AI_PAID_MAX_CAP`: for a workspace paying through Stripe, which is billed for managed AI at cost plus 10%, its monthly limit when its admins set none (50 when empty), and the most they can set (500 when empty). While a payment is failing, the limit is the default at most. See [decision 0090](../docs/decisions/0090-ai-on-the-invoice.md).
- `AI_PERSON_DAILY_CAP`: the most managed AI may charge one person in a UTC day, across workspaces, in dollars; 5 when empty.
- `AI_CHAT_ANSWER_CAP`: the most one chat answer may cost before it stops asking the model again, in dollars; 0.50 when empty.
- `AI_ENDPOINT_PORTS`: ports beside 443 that workspaces' own endpoints may use, separated by commas. `AI_PRIVATE_ENDPOINTS=on` lets endpoints on private addresses, and http, through: only on a self-hosted install where the private network holds nothing else.

The server refuses to start with `ANTHROPIC_CUSTOM_HEADERS` or `OPENAI_CUSTOM_HEADERS` set, since the SDKs would add those headers to every workspace's requests. Workspaces made before AI arrived start with it off; new ones start with managed AI on, but a workspace on Free is refused managed AI until it has a paid plan or a comp (`admin plan <workspace> team`; [decision 0088](../docs/decisions/0088-plans-and-limits.md)). Its own key or endpoint still works.

**Check it by hand.** The tests answer with a stand-in, so this is the only check of the real providers:
1. As an owner, open **Settings → AI** and switch AI on. Select a sentence on a page, choose **Ask AI**, then **Improve writing**. The answer should stream in a few words at a time, not all at once; if it arrives in one piece, something between the browser and the server buffers or compresses `/api/ai/inline`. Choose **Accept**, then undo it in one step.
2. Choose **Stop** while an answer is being written. **AI** should count one request for the month.
3. Choose **Your own Anthropic key**, paste a key and choose **Check**: its models should be listed. Save it, ask again, then go back to **Managed by us**, which should forget the key.
4. In Postgres, `SELECT encode(sealed_key, 'escape') FROM app.ai_setting` should show no `sk-`.

## Connecting AI tools by OAuth (hand check)

AI tools that can't take a pasted token connect to `/mcp` with OAuth: the tool sends the person to a consent screen in the app ([decision 0085](../docs/decisions/0085-mcp-oauth.md)). It needs no setting of its own. The tests use the MCP SDK's own client, so this is the only check of the real ones. Do it after a redeploy with this release, as an owner with **MCP for** the workspace ticked on **AI**. Each tool's screens change often: if a step's names don't match, follow the tool's current instructions for adding a remote MCP server.

1. **Claude's connectors.** In Claude (claude.ai), in its connector settings, add a custom connector with the address `https://staging.example.com/mcp`, and connect it. Claude reaches the server from its own, so the site must be public.
2. **Claude Code.** `claude mcp add --transport http staging https://staging.example.com/mcp`, with no header, then start `claude`, run `/mcp` and choose to authenticate. If the command has changed, check `claude mcp add --help`.
3. **ChatGPT.** With developer mode on, add a connector with the address `https://staging.example.com/mcp`, and choose OAuth if it asks how to sign in.

For each, on the consent screen:
- It should show your email address, the tool's name as what it "says it is", and either the host of its details document or "the app itself, which registered here: not verified".
- It should say where approving sends you: the tool's own host, or an app on this computer.
- Choose **Read and write** and **Connect**. The tool should say it's connected. Ask it who you are in the workspace: `whoami` should name you, with the level you chose.
- **Settings → Connected AI tools** should list it as a connected app. Ask it to add a line to a page: **History** should show it by the tool's name, marked "(connected app)".
- Revoke it there. Its next call should be refused, and so should its next refresh, so it has to ask you again.

**Record, for each tool**, in the PR or the acceptance list:
- Whether it named itself by a details document or registered itself: `SELECT client_id, client_kind FROM app.api_token WHERE client_kind IS NOT NULL` gives `metadata` with the document's address, or `registered` with a `cli_…` id.
- The return addresses it gave. For one that registered, `SELECT id, name, redirect_uris FROM app.oauth_client`. For one with a details document, the `redirect_uris` in that document (`curl` its address).
- What the consent screen said about where it came from and where it sends you.

A return address on `localhost` must match its port exactly; on `127.0.0.1` or `[::1]` it may come back on any port (decision 0085).

If the consent screen says it can't connect the app, the tool's details or its return address didn't check out. The server's log says why a details document couldn't be used.

## Stripe: payments

Owners buy Starter and Team on the plan screen through Stripe's hosted Checkout, and change or cancel them in Stripe's customer portal (M7 PR 2; [decision 0089](../docs/decisions/0089-stripe.md)). Without these settings billing is off: the plan screen sells nothing, the webhook answers 404, and plans are set with `admin plan`. Staging uses a Stripe sandbox (test mode); production a live account.

1. **Key.** In Stripe's dashboard, under Developers, API keys, press **Create secret key**, choose your own integration and **custom permissions**, and give Write on Customers, Checkout Sessions, Customer Portal, Products, Prices, Subscriptions, Charges and Refunds (a second subscription made by mistake is refunded) and Invoices (managed AI goes on invoices, and a final invoice is made when a subscription ends; invoice items come with it). Leave everything else at None. In live mode, give it an IP access policy for the server's address. Set it as `STRIPE_SECRET_KEY` (`rk_test_…` on staging). A secret key (`sk_…`) works too, but gives the server more than it needs.
2. **Products, prices and portal.** Redeploy, then in the server's container run `node apps/server/src/admin/bin.ts stripe-setup`. It makes a product and monthly price for each paid plan from the plans module, with lookup keys `flat_<plan>_monthly`, and the customer portal's settings: switching between Starter and Team, upgrades charged at once, downgrades and cancelling at the period's end, no pausing. It's safe to run again, and after a price changes in the plans module it moves the lookup key to a new price, leaving those on the old one where they are (the server reads their plan from the price's metadata). A running server keeps selling the price it last looked up for up to 10 minutes; restart it to sell the new one at once.
3. **Webhook.** Under Developers, Webhooks (event destinations), add an endpoint at `https://<your host>/api/stripe/webhook` with **snapshot** payloads, an API version of the server's release (the part after the date in `API_VERSION`, `apps/server/src/stripe/api.ts`, such as `endive`; if the dashboard doesn't offer the exact date, take the newest of that release: the server reads only the customer and ids from an event, then the rest from Stripe at its own version), and these events: `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed` and `invoice.created`. Set its signing secret (`whsec_…`) as `STRIPE_WEBHOOK_SECRET` and redeploy.
4. **Stripe's own emails.** Under Settings, Billing, turn on receipts, failed-payment emails and card-expiry reminders: the server sends none of these. Leave Smart Retries at their default. Stripe Tax stays off for now (question 9); Checkout collects addresses from the start.
5. **Alerts**, optional: `BILLING_ALERT_EMAIL` is emailed, through the sign-in mail, about a second subscription that was cancelled and refunded, or a price that names no plan. Without it they're only in the server's log.

**Check:** as an owner of a Free workspace, open Billing, press Upgrade to Starter, and pay with Stripe's test card `4242 4242 4242 4242`. Back on the plan screen, Starter shows within seconds. `admin plan <workspace>` says `Starter, through Stripe (active)`. Manage billing opens the portal. For a renewal and a failed payment, use a test clock in the sandbox (card `4000 0000 0000 0341`).

**Rotating the key:** make the new restricted key, set it, redeploy, then delete the old one; Stripe lets an old secret key keep working for up to 7 days when rolled from the dashboard, so the order isn't critical. **Rotating the webhook secret:** roll it in the dashboard with an overlap (Stripe signs with both secrets meanwhile), set the new one and redeploy before the overlap ends.

**Moving a paying workspace to Business:** the portal doesn't offer Business, and `admin checkout <workspace> business` refuses a workspace that already pays. Open its subscription in Stripe's dashboard and change the price to the one with lookup key `flat_business_monthly`; the plan follows within seconds.

**Managed AI on the invoice** ([decision 0090](../docs/decisions/0090-ai-on-the-invoice.md)): a paying workspace's managed AI goes on its renewal invoice, a line for each calendar month that ended more than a day before, added at `invoice.created` while the invoice is a draft. So `invoice.created` must stay on the webhook: without an answer, Stripe holds each renewal invoice for up to 72 hours. When a subscription ends, the nightly check puts what's left, the month in progress included, on a final invoice and charges it, or waives it under $0.50. A declined final invoice alerts `BILLING_ALERT_EMAIL` and follows Stripe's reminders. **Check:** in the sandbox, use managed AI in a paying workspace, then advance a test clock past the month's end and the renewal: the renewal invoice has a "Managed AI, <month>" line. Then cancel the subscription in the portal, advance the clock past its end, and run the nightly check (or wait a night): a final invoice for the rest is charged to the subscription's card.

**The nightly check** compares every workspace that has a Stripe customer with its subscriptions and corrects the plan, so a webhook missed for three days can't leave a workspace on the wrong plan. Corrections are logged as `server: billing: the nightly check corrected …`.

## Deleting workspaces and accounts

Owners delete a workspace in Settings, under General, after typing its name, and anyone deletes their account on This device (or from the screen shown when they're in no workspace), after a fresh sign-in (M7 PR 4; [decision 0092](../docs/decisions/0092-deleting-workspaces-and-accounts.md)). A deleted workspace is gone for everyone at once, its subscription is cancelled without a refund, and it is kept 30 days before the nightly purge deletes it.

- **Undo** within the 30 days: `node apps/server/src/admin/bin.ts restore-workspace <workspace>`. The people the deletion removed come back. Invites stay revoked and the plan is Free: an owner buys again. `admin plan <workspace>` says when a workspace was deleted. If everyone in it has deleted their account since, the undo is refused; `restore-workspace <workspace> --force` brings it back empty, then `admin invite <workspace> <name> --role owner`.
- **A workspace with no owner** (one from M1): `admin delete-workspace <workspace>`.
- **A subscription bought after a deletion** (a Checkout opened before it) is cancelled and refunded in full at its first event, and emailed to the alert address.
- **A purge held back** is logged nightly as `server: deleted workspace <id> is held back from its purge`: its subscription is still live, or its managed AI isn't billed yet. Look at the customer in Stripe's dashboard; the nightly check cancels the subscription and makes the final invoice, and the purge follows.

**Check:** in the sandbox, as the owner of a paying workspace with some managed AI used, delete it from Billing. The subscription shows cancelled in Stripe's dashboard, with a final invoice for the AI (or none under $0.50), and other members' devices show "No longer in" the workspace.

## Ending sessions

Anyone ends their own other sessions on This device (M7 PR 6b; [design](../docs/design/m7-6b-sessions.md)). For a person who can't, or after a suspected leak:

- `node apps/server/src/admin/bin.ts sign-out <email>` ends every session of that account; its open pages close at once.
- `node apps/server/src/admin/bin.ts sign-out --all` ends everyone's. Everyone signs in again; changes a device hadn't sent yet wait on it until they do.

**Check:** sign in on two browsers, run `admin sign-out <email>`, and each shows "Your session has ended" on an open page (or the sign-in screen, if it was elsewhere in the app).

## Google sign-in

Without Google settings, the sign-in screens show only the code form.

1. **Set up the consent screen.** In the Google Cloud console, create a project for this environment, then open **Google Auth Platform**:
   - **Branding:** the app's name, a support email and the site's address.
   - **Audience:** External. While the app is in **Testing**, only the test users you list can sign in. Publish it to let anyone in. The app asks only for `openid`, `email` and `profile`, which need no review by Google.
   - **Data access:** add nothing. The defaults are those three scopes.
2. **Create a client.** Under **Clients**, create one of type **Web application**, with:
   - **Authorized redirect URIs:** `https://staging.example.com/api/auth/callback/google`, exactly. The address must match `PUBLIC_URL`.
   - **Authorized JavaScript origins:** none. The browser never talks to Google's APIs itself.

   Copy the client ID and the client secret.
3. **Set the settings, then redeploy:**
   - `GOOGLE_CLIENT_ID`: ends in `.apps.googleusercontent.com`;
   - `GOOGLE_CLIENT_SECRET`.

   Set both or neither: the server refuses to start with one alone.

**Check it by hand** (the plan checks Google only on staging). Use a private window for each step:
1. Open the site signed out. **Continue with Google** should show above the email form.
2. **An existing account:** someone who already signs in by code chooses Google with the same Gmail or Google Workspace address. They should land in their workspace, under the name they chose when joining, not their Google name.
3. **A new person joining:** open a fresh invite link and choose Continue with Google with a new address. Google should send you back to the invite, which asks for your name and then joins.
4. **No invite:** choose Continue with Google on the sign-in screen with an address that has no account. You should come back to sign-in with "There's no account for that Google address", and no account should be made.
5. **Cancelled:** start Google sign-in and choose **Cancel** at Google. You should come back with "Google sign-in was cancelled."
6. In Postgres, `SELECT "accessToken", "refreshToken", "idToken" FROM auth.account WHERE "providerId" = 'google'` should show only nulls. The server keeps no Google token.

If Google shows `redirect_uri_mismatch`, the redirect URI in the client doesn't match `PUBLIC_URL` plus `/api/auth/callback/google`.
