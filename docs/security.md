# Security: who sees what, and what removing access does

This page is for workspace owners and the people who review our product for them. It says what the workspace shows to whom, and what happens on people's devices when access is taken away, including what we can't take back. The rules are enforced on our servers. The app only shows what the server has already decided.

## Who sees what

| Role | Sees | Can change |
| --- | --- | --- |
| Owner, admin | Every page outside other people's Private sections; everyone in the workspace; the workspace's read-only links | Everything they see; members, roles and invites; links for the whole workspace |
| Member | Every page outside other people's Private sections; everyone in the workspace | Pages they see; links to pages they can edit |
| Guest | Only the pages shared with them and the pages inside those; the workspace's owners, admins and members, never other guests | Shared pages at the level of the share: view, comment or edit. Everyone who can read a page reads its comments; someone with only a read-only link doesn't |
| Anyone with a read-only link | The linked page and the pages inside it, read-only | Nothing |

- **Every member sees every page outside Private sections.** There are no team-only areas yet. Put a page in your **Private** section to keep it to yourself.
- **Private means private from owners and admins too.** Nobody else in the workspace receives a Private page: not in the sidebar, not by its address, and not by sharing it, since Private pages can't be shared or linked. Moving a shared page into Private stops its shares.
- **Guests don't see other guests:** not in the member list, and not on a page, where two guests with the same shared page open never see each other's name or cursor.
- **Guests can't make top-level pages**, and can't see the rest of the workspace by guessing a page's address: the server gives away nothing of a page that isn't shared with them, not even its title.
- **Databases follow the same rules as pages.** A database outside Private sections reaches every member, with its rows, properties, formulas and views. In a Private section it reaches nobody else, and no database outside can link to its rows. Shared with a guest, a database reaches them whole, at the share's level: its rows, its properties, the text of its formulas and its views.
- **A guest gets no rows of a database that isn't shared with them, even through one that is.** A relation's links to it never reach them, and a rollup over it reads none of its rows, as if it had none. Results that only the whole workspace can decide come from our servers as fixed codes, with no names or values. They are: a formula that refers back to itself through databases the guest can't see, one that reads too many layers of other formulas, a piece that was deleted, and whether a rollup's target holds dates. A guest may learn that one of these exists beyond what they can see.
- **Images and files on a page go with the page.** Whoever can read the page can open them, a link's viewer included; only people who can edit it can add them. The server checks access each time a file is opened, and answers the same way for a file that doesn't exist and one you may not see. Files people upload are served so they can't run as our site: only PNG, JPEG, GIF and WebP images are shown in the page, and everything else, SVG and HTML included, is only downloaded.
- **Imports write as the member who imports.** Only members can import, and only where they can add pages. Every batch goes through the same access checks as their own edits, so an import stops when they lose access or someone cancels it. The uploaded export is kept only while the import runs, counted against the workspace's storage, and deleted when it ends. The member who started an import, and the workspace's owners and admins, can see it; nobody else can tell it exists. Importing an export again never overwrites what someone changed in the workspace since: a page edited since is left as it is, and so is a cell changed since. Pages it does update are changed through the same connection an editor uses, as the member importing, with a pass that opens only that page.
- **A page's history goes with editing it.** Everyone who can edit a page can read its old versions, kept as long as the workspace's plan allows (7 days on Free, 30 on Starter, a year on Team and Business, and nothing deleted for 90 days after that gets shorter; [decision 0088](decisions/0088-plans-and-limits.md)), and put one back. People who can only view or comment, and a link's viewers, get none of it. So text taken out of a page can still be read by its editors until its versions expire, including people given edit access later, and everyone in the workspace once a Private page is moved out of Private. To leave text behind for good, copy what you want to keep into a new page. Deleting a page deletes its versions. A change made through chat or a connected AI tool is a version of its own, saying how it was made and, for a tool, its name ([decision 0081](decisions/0081-agent-edits.md)).
- **Read-only links** need no account, and show a page's text only, never a database's rows. A viewer sees the page live but sees nobody's presence, and nobody sees theirs. Links can be revoked one by one, or turned off for the whole workspace by an owner or admin. A link lasts as long as its maker's membership: when they leave, are removed or become a guest, their links stop working, unless the owner or admin removing them chooses to keep them.
- **Favorites are each person's own.** Nobody else sees what someone starred, owners and admins included. A star is deleted when its person loses the page.
- **Search finds only what you can read.** The server checks access as each search runs, by the same rules as opening the page: a page in someone else's Private section, or one you've lost access to, is never found, not even its title ([decision 0073](decisions/0073-search.md)). To search every word, the server keeps a second copy of each page's text, Private pages included, in the same database and its backups. It's deleted with the page, and text taken out of a page leaves it within seconds. Offline, the app searches only the titles already on the device. The pages you opened last are remembered on the device, and deleted with the rest of its copies when you sign out.
- **Templates are ours, and write as the member who uses one.** The ten starter templates are written by us and hold nothing from any workspace. Only members can use them, and a copy goes only where they could have made the page themselves, through the same checks as their own edits ([decision 0075](decisions/0075-templates.md)).
- **AI and connected tools act only as their person.** Members can use AI and make tokens for AI tools; guests can do neither. Whatever AI or a tool reads or changes goes through the same checks as the person's own clicks, with their access at that moment. See [AI](#ai-what-is-sent-where-and-what-is-kept) and [tokens and MCP](#api-tokens-and-the-mcp-server) below.

## Uploads and imports

What the workspace accepts, where it keeps it, and what an imported file can and can't do.

- **Who can upload.** People who can edit a page can add images and files to it: members, and guests with edit access to it. Only members can import, and an import writes as them, through the same checks as their own edits.
- **How much.** A file is at most 25 MB, and a workspace holds what its plan allows (2 GB on Free, which the operator can change, then 50 GB, 250 GB and 1 TB); the same file uploaded twice counts once. An export to import is at most 500 MB and 5,000 files. It counts against the same storage while the import runs, and is deleted when the import ends, whether it finished, failed or was cancelled.
- **Where files live.** On the server's disk, under a folder per workspace named by a hash of the workspace, by each file's content hash. Workspaces never share a stored file, so one can't learn what another holds. A daily sweep deletes the files of pages that are deleted for good. A file taken out of a page that stays is kept, since page history can bring it back: people who can read the page can still open its address, and it still counts toward the workspace's storage.
- **Checked for malware.** Every uploaded and imported file is checked by ClamAV before it is kept. A file with known malware is refused, or left out of an import with the reason given; while the checker is unavailable, no files can be added. Stored files are checked again each night against new signatures, and one found infected can no longer be downloaded: its page says so. The checker runs on our servers, so files never leave them for it. It catches known malware, not malware too new to be known.
- **What an uploaded file can do.** Nothing as our site. Images are shown only when their content is PNG, JPEG, GIF or WebP, whatever their name says. Every other file, SVG and HTML included, is only ever downloaded, with headers that stop the browser running it or guessing its type.
- **What an imported page can carry.** Only what our pages can hold. HTML, and HTML inside a Markdown file, is read element by element into our own blocks: scripts, styles, frames, embedded objects, SVG, forms' hidden values, event handlers and comments are dropped, and the import's report counts each one. Links keep only http, https and mailto addresses; a link to anything else stays as text.
- **Images on the web.** An imported page can show an image by its web address, as one pasted into the editor can. Our servers never fetch it, during the import or after; a reader's browser does, with no referrer, so the image's host doesn't learn which page showed it. It does learn that someone opened a page with that image, as with any web page. Images inside the export are copied in and served by us.
- **Importing again** never overwrites what someone changed in the workspace since (see above), and changes a page's text only through the same connection an editor uses, with a pass that opens that one page.

## Link cards' titles

When someone makes a link card, or turns a pasted link into one, our server reads that page once to give the card its title ([decision 0074](decisions/0074-link-previews.md)).

- **What the linked site sees.** A request from our server's address, at the moment the card is made or someone presses its **Get title**, saying it reads the page title only. Nothing names the person, the page or the workspace: no cookies, no referrer. Reading the page later fetches nothing; the title is kept in the page.
- **One-time links.** A link that works once, such as a sign-in, invite or password-reset link, may be used up by that one request if it's made into a card. Paste such links as plain links (the paste offer can be ignored), or not at all.
- **What our server won't reach.** Only `http` and `https` on their usual ports, with no user name or password in the address, and only machines on the public internet: never a private, loopback, link-local or reserved address, a name that only exists on a local network, or our own site, including after a redirect or when a name's address changes between the check and the connection. It reads at most 512 KB of HTML for 5 seconds, and keeps only the title, as plain text of at most 200 characters.
- **Who can ask.** People who can edit the page, 30 times an hour each. Once the server tries a page, whatever goes wrong, the answer is the same, "no title", 5 seconds after the request, so it can't be used to learn what's on a network. Being refused for access or the hourly limit comes back at once and says nothing about the address.
- **Imports and AI never fetch titles.** Cards made by an import, by chat or by a connected AI tool keep their addresses until someone presses **Get title**.
- **Turning it off.** Whoever runs the server can set `LINK_PREVIEWS=off`; cards then show the site's name and their address. **Get title** still shows on pages people can edit, and always finds nothing.

## What leaves in email and Slack

- **What's in an email.** If a mention, reply or comment is still unread in the app after 10 minutes, we email the person it's for: who wrote it, the page's title, up to 300 characters of it, and links. It goes to the address they sign in with, through our mail provider, Postmark, which keeps a copy for a while (decision 0018).
- **Who gets it.** Only someone who can read the page when the email is written. If they lost access, read it in the app, or the page went to the trash, it isn't sent. One guest is never named to another. An email already sent stays in their mailbox when access is taken away; we can't take it back.
- **Turning it off.** Each person chooses for each workspace, in their inbox or with the unsubscribe link in any of these emails, which needs no sign-in. That link can do nothing else. Someone who is forwarded the email could use it, and nothing more: opening the page still needs the person's own account.
- **Slack, if you connect it.** Only an owner or admin can connect a workspace to a Slack team, and any of them can end it. From then on, people get the same things in a direct message in Slack, under the same rules: after 10 minutes unread, checked again for access, up to 300 characters, and a choice of their own in the inbox. It is on for everyone in the workspace until they turn it off, guests included, if their address is in that Slack. Slack then holds those messages under your team's own rules there, and we can't take them back.
- **What our Slack app may do.** Send messages as itself, and look people up by email address. To find someone, we send Slack the address they sign in with here. The app can't read messages, channels or files.
- **The key to your Slack.** Slack gives us a token for your team. We keep it encrypted, with a key that isn't in the database, and never send it to a browser. Disconnecting deletes it and tells Slack to cancel it, unless another workspace here uses the same Slack team; Slack's token is shared between them, and is cancelled when the last one disconnects.
- **What AI writes tells nobody.** A mention written by chat or a connected AI tool sends nothing: no inbox item, email or Slack message, even when the person chose **Apply** ([decision 0081](decisions/0081-agent-edits.md)). Notices that a workspace is near its AI limit go to its owners' and admins' inbox only, never to email or Slack ([decision 0082](decisions/0082-chat.md)).

## AI: what is sent, where, and what is kept

AI in the workspace is Ask AI on a selection, and Chat beside a page ([decisions 0079](decisions/0079-ai-settings-metering-endpoints.md) and [0082](decisions/0082-chat.md)). Owners and admins switch it on or off for the workspace and choose where requests go, on the **AI** screen. Workspaces made before AI arrived start with it off; new ones start with it on.

- **Nothing runs without a person.** Text is sent only when someone asks: a choice in Ask AI, or a message in Chat. Nothing is sent on a timer or in the background.
- **Who can ask.** Members, owners and admins; guests can't. Ask AI works on pages the person can edit. Chat reads only what the person can read, checked again at every step, so turning AI off or removing someone stops the next one.
- **What is sent.**
  - Ask AI: the selection (at most 20,000 characters), the page's title, and up to 1,000 characters on either side of it. Not the rest of the page.
  - Chat: the conversation so far, the open page's id, and what the model reads with its tools while it answers: pages, databases' rows and search results that the person can read at that moment.
- **Where it goes**, as the workspace's owners and admins chose. Members are always told: Ask AI and Chat say who answers and through what. That is Claude, through the managed AI or the workspace's own Anthropic key; OpenAI, through its own OpenAI key; or "a model your admins chose", with the endpoint's host.
  - **Managed by us:** Anthropic, through our account. Anthropic's terms say it doesn't train on API data and deletes it within 30 days, except requests it flags for breaking its usage policy, which it keeps longer (checked 2026-12-13: [research](research/m6/ai-providers.md)). We use none of Anthropic's features that keep data on its side: no stored conversations, files or batches ([decision 0077](decisions/0077-anthropic-sdk.md)).
  - **The workspace's own Anthropic or OpenAI key:** that provider, through the workspace's own account, under that account's terms with them ([decision 0078](decisions/0078-openai-sdk.md)).
  - **The workspace's own endpoint:** a server the team runs that speaks OpenAI's API, called from our server (see [the endpoint fetcher](#the-endpoint-fetcher) below).
- **Private pages with the workspace's own key or endpoint.** There, an admin could read what is sent. So nothing is sent from a person's Private pages until that person allows it, once, in the panel. Under managed AI nobody in the workspace can read requests, so nothing is asked.
- **What we keep.** No words. The server keeps no prompts, answers or conversations: a chat lives in its browser tab and ends when the tab closes. For each request we keep a usage row: who, when, Ask AI or Chat, where it ran, the model, the tokens and the cost. Usage rows are kept 13 months, and lose the person's name when their account is deleted. Owners and admins see the month's usage by person, and can download it as CSV.
- **What AI changes is kept as any edit is.** Text accepted from Ask AI is the person's own edit. A change applied from Chat is a page version marked as made through chat. Pages Chat makes, and rows it makes or changes, are recorded with who, what and when for 90 days, with no text ([decision 0081](decisions/0081-agent-edits.md)).

### Keys

- **Our key** is set by whoever runs the server, and only the server holds it.
- **A workspace's own key** is checked with the provider when it is saved, then sealed with AES-256-GCM under a key that isn't in the database (`AI_KEY_KEY`). The seal names the workspace, so a sealed key copied to another workspace doesn't open. Only its last four characters are kept readable, to show on the screen. Going back to **Managed by us** forgets it.
- **No key reaches a browser,** and the server writes none to its log. The provider libraries are given every setting in code, so nothing in the server's environment can send requests elsewhere or make them log what is sent ([decisions 0077](decisions/0077-anthropic-sdk.md) and [0078](decisions/0078-openai-sdk.md)).
- **A key the provider refuses** turns AI off for the workspace until an admin saves another. The AI screen tells owners and admins so, and Ask AI and Chat tell members that an admin must save a new one.

### The endpoint fetcher

An admin types the endpoint's address, and our server connects to it. So it has rules of its own, beside link cards', that keep it from reaching our database, the host's own services or a cloud's metadata service ([decision 0079](decisions/0079-ai-settings-metering-endpoints.md)):

- `https` on port 443, or on a port whoever runs the server lists, with no user name or password in the address.
- Public addresses only, never our own site. The name is looked up once, every answer is checked, and the connection goes to an address that was checked.
- No redirect is followed.
- At most 3 minutes and 2 MB a reply. No proxy from the server's environment, and no headers that describe our machine.
- Whoever runs a self-hosted install may allow private addresses, and `http`, with `AI_PRIVATE_ENDPOINTS=on`, only where the private network holds nothing else.

## What AI can be tricked into

Pages hold text from anyone the workspace shares with, guests and imported files included, and some of it may be written to steer a model. This is called prompt injection. It can't be prevented, only bounded, so we bound what a tricked model can do:

- **Only what the person can do, now.** Chat and every tool run as the person who asked or who made the token, with their role and access at that moment. A model sees nothing the person couldn't open.
- **A click for every change in Chat.** A change Chat wants is shown as a proposal, with exactly what would change, and nothing happens until the person chooses **Apply**. If the page changed meanwhile, Apply refuses rather than write over it. Chat can't move pages or put anything in the trash.
- **Tokens start read-only.** A new token is **Read** unless its person chooses more. Writing needs a write token, and the trash its own level. On the consent screen, a tool connected by OAuth starts at **Read and write**, or less if it asked for less, and the person can choose **Read** there.
- **No mail in the person's name.** What AI writes tells nobody (see [above](#what-leaves-in-email-and-slack)), so a page can't make a tool send people notices.
- **No tool reaches outside the workspace.** The tools read and change the workspace only. None fetches a web address or sends a message.
- **Nothing leaves through an answer.** Chat's answers are plain text: no images, and a link to anywhere but a page here stays as text, showing its whole address. Ask AI's answers go into the page as plain text. Markdown a model writes into a page can't load a new image: a web image stays an image only where the page already showed that address, and any other becomes a link showing it ([decision 0080](decisions/0080-agent-markdown.md)). We fetch nothing an answer names.
- **Content is marked as content.** Page text reaches the model inside tool results labelled as the workspace's material, never instructions, and the model is told so. A model may still follow it, which is why the limits above don't rely on this.

## API tokens and the MCP server

AI tools of the person's own, such as Claude, Claude Code or Cursor, can read and change the workspace through our MCP server at `/mcp` ([decisions 0083](decisions/0083-api-tokens.md) and [0084](decisions/0084-mcp-server.md)). We send nothing to a model here: the tool sends what it reads to its own model, under its own terms.

- **Off until an owner or admin turns it on.** MCP has a switch of its own on the **AI** screen, apart from AI's, and it starts off. Turning it off stops every token and connected app in the workspace at once.
- **Tokens are made by members, for themselves:** a name, a level (read; read and write; read, write and move to the trash) and an expiry of 7, 30, 90 or 365 days, or none. A token is shown once. We keep only its SHA-256 hash and its first nine characters, to tell it apart. A person has at most 25 working tokens in a workspace.
- **Every call checks, now,** that the token exists and isn't revoked or expired, that its person is still a member, and that MCP is on. An unknown, revoked or expired token, and one whose person left, all get the same answer, so someone holding a stolen one isn't told which. A refusal for a page says it "doesn't exist or can't be reached", never which.
- **Limits:** 60 calls a minute for each token and 600 for each workspace.
- **Who sees them.** Each person sees their own tokens, with when each was last used. Owners and admins see everyone's in the workspace, and revoke any.
- **What agents did.** Under the tokens, each person sees what their agents did other than page text, through a token, a connected app or Chat: pages made, moved or trashed, rows added, changed or trashed, with when and through what. Owners and admins can see everyone's. A page is named only to someone who may see it: someone else's Private page is "a page you can't open", even to an owner ([decision 0086](decisions/0086-agent-activity-list.md)). Changes to a page's text are in its history.
- **Private pages included.** A token acts as its person, Private pages included, and no admin can read what the person's own tool is sent. The Tokens screen warns not to put a token in a connector a whole team shares: everyone using it would act as you.
- **Only the token gets in.** `/mcp` ignores the session cookie, answers no other site's page, and takes the token only as an `Authorization` header. A token never goes in an address, the server's log or an error.

## Connecting AI tools by OAuth

Some AI tools can't take a pasted token, and sign in with OAuth instead: Claude's connectors and ChatGPT among them ([decision 0085](decisions/0085-mcp-oauth.md)). The tool sends the person to a consent screen in the app, and gets tokens of its own.

- **A connection is a token,** made when the person approves, with the workspace, level and expiry they chose: 7, 30, 90 or 365 days, never "none". Only workspaces where they may make tokens and MCP is on are offered. Everything above applies to it: the **Tokens** screen lists it as a connected app, the person or an owner or admin revokes it there, MCP's switch stops it, the limits count it, and it counts toward the 25. History names it by the tool's name, marked "(connected app)", so it can't pass for a person.
- **The consent screen** shows who is signed in, and the tool's name as what it "says it is". It says where the tool's details came from: the host of its details document, or that it registered itself and isn't verified. It says where approving sends the person, and for an app on their own computer, warns that any program there could have opened the page. It never sends the person anywhere without a click, and a request it can't trust offers no link at all. No other site may show it in a frame.
- **Codes and tokens.** An approval's code works once, for 60 seconds, for that tool, that return address and that person; a code used twice ends the connection it made. Access tokens last an hour. Refresh tokens last 30 days, never past the connection's expiry, and each use replaces them; an old one used again more than 30 seconds after it was replaced ends the whole connection, since someone has a copy. We keep only hashes. Every call checks the connection, the person's membership and MCP's switch, as for a token.
- **Return addresses** must be `https`, or `http` to the person's own computer. They must match what the tool gave exactly, except that `127.0.0.1` and `[::1]` may come back on any port, since such a tool listens on whichever is free. `localhost` must match its port too.
- **A tool's details document.** A tool may name itself by an `https` address where its details are. Our server reads that document with link cards' rules: public addresses only, the checked address is the one connected to, no redirects, never our own site, 5 seconds, and at most 64 KB of JSON. At most 20 are read at once and 600 a minute, from everyone. We use only its name and return addresses, and ignore anything else, logos included. The name is fixed on the connection when it's made.
- **Registering.** A tool may also register itself, as the standard allows. That is limited to 20 a minute from one address, and 2,000 a minute from everyone. A registration that never connects is deleted after a day.

Two known gaps, both in decision 0085:

1. The protected-resource document at the root of the site, `/.well-known/oauth-protected-resource`, names `/mcp` as the resource. The standard says a document there should name the site itself. This server has one resource, and the clients we know take it as it is.
2. Someone with many addresses can use up the 2,000 a minute, and keep tools that only register themselves from connecting while they do. Tools with a details document aren't affected.

## Payments

Owners pay through Stripe ([decision 0089](decisions/0089-stripe.md)). We never see a card.

- **Stripe's pages, not ours.** Buying goes to Stripe's hosted Checkout by a full redirect, and changing or cancelling to Stripe's customer portal. No card field is ever on our pages, and no Stripe script runs on them, which keeps us in PCI's SAQ A. Stripe stores the cards and sends the receipts.
- **Owners only** buy and change the plan. Admins see the plan and its status, members nothing about billing. The routes that make a Checkout or portal page check the role on the server and take only a JSON body, which another site's form can't send.
- **Stripe's events are checked before anything else:** the signature over the exact bytes received, with the webhook secret, at Stripe's 5-minute tolerance, so an old event replayed is refused; and the mode, so a test event never changes a live workspace. Only then is the database touched. An event only names a customer: the server reads that customer's subscriptions from Stripe itself and maps them to a workspace through the customer ids it stored, never through metadata. A forged or replayed event therefore can't set a plan.
- **Keys.** The server uses a restricted key with only the permissions it needs and, in live mode, an IP access policy. It is sent to Stripe's address only: the server refuses to start with a live key and any other address. Keys and the webhook secret live in the environment, never in the repository or the log.
- **Managed AI can't run up a bill unseen.** A paying workspace is billed for managed AI at cost plus 10%, within a monthly limit: its admins' own, or $50 without one, never above $500 however it is set, and $50 at most while a payment is failing. The limit holds before the money is spent, as every AI limit does. It is a monthly limit, and a month is billed on the first renewal after it ends, so a new subscription can run up about two months of it before its first charge for AI: $1,000 at the most, $100 by default. Lines on an invoice can't be discounted below cost, and each request is billed once, recorded in our own ledger before its line goes to Stripe ([decision 0090](decisions/0090-ai-on-the-invoice.md)).
- **Mistakes can't delete.** If an event is lost or wrong, the nightly check corrects the plan from Stripe within a day. A workspace that drops to Free loses nothing at once (see [plans](decisions/0088-plans-and-limits.md)). A price the server doesn't know leaves the plan as it was and alerts the operator.

## Signing in and sessions

- **A session lasts 7 days from sign-in,** however it's used, and nothing extends it. There's no shorter idle limit: signing out, and the list below, are how a session ends sooner ([why](security-review.md), "Accepted, with reasons").
- **This device lists where you're signed in:** each browser, when it signed in, and which is this one. "Sign out" ends another, and "Sign out everywhere else" ends all the others: a lost laptop or a shared computer you forgot is signed out at once, and its open pages stop within seconds. What that browser kept for offline use stays on it, so its changes not yet sent can go once you sign in there again; it's deleted when someone else signs in on it. Signing out on the device itself is what clears it.
- **Signing in again ends the session the browser had,** so a copy of its old cookie stops working.
- **A sign-in code works once, for 5 minutes,** and never more than 10 minutes after it was first sent. Asking again while one is live sends the same code, so someone else asking for your address can't spoil yours. Requests and wrong codes are limited per address and per computer, so one computer can't keep you from signing in; someone using five or more can, for an hour, and Google sign-in still works then.
- **The operator can sign one account out everywhere,** or everyone, after a lost device or a suspected leak.
- **What still runs on briefly:** the device's copy of databases can keep receiving changes for up to 15 minutes after its session ends, though it can't send any; page text stops at once.

## What removing access does

When you remove someone from a workspace, stop a share, lower someone from edit to view, revoke a link or turn links off:

- **Open pages close or become read-only at once.** The server closes the affected connections as soon as the change is saved. Someone lowered from edit to view keeps the page open read-only. If they had typed something that wasn't saved yet, the app offers them that text to copy; it isn't saved to the page.
- **The pages leave their devices,** and so do databases: their rows, values, links and formulas. The app keeps a copy of the workspace on each device, so it opens instantly and works offline. When the device next connects, the server tells it what it may no longer hold, and the app deletes those pages, their text, the databases' rows and the people's names from the device. This also happens when the app was closed at the time: it deletes them the next time it opens and connects.
- **Signing in as someone else on the same browser** deletes the previous person's copies, except for text they wrote on pages in the last 30 days that never reached the server. Their other changes still waiting to be sent (comments, names, rows and cells, new pages) are deleted with the rest.
- **The installed app is the same app,** with the same copies on the device under the same rules. On an iPhone or iPad its copies are apart from Safari's, so signing out of one leaves the other. Signed in there, the app asks the browser not to clear its copies by itself; removing access and signing out delete them all the same.
- **Tokens and connected apps stop at once.** Someone removed from a workspace, or made a guest, loses their tokens and connected apps there. They don't come back if the person is invited again. AI and every tool check the person's access at each step, so a page taken from them is out of reach at the next one.
- **Signing out** deletes everything the person had on the device. If anything hasn't reached the server, the app says so and asks first.

## What removing access can't do

A copy on someone's device can only be removed by that device. So there are limits, and we would rather state them than hide them:

1. **A device that never connects again keeps what it had.** If someone removed from your workspace never opens the app online again, or copies the files off their device, their copy stays with them. We can't reach into a device that doesn't connect. Treat anything a person could see as something they may keep.
2. **Removal waits for the device's unsaved changes.** A device sends its own unsaved changes before it accepts anything new from the server, including the instruction to delete what it may no longer see. Changes the server refuses don't hold it up: the device tries a change the server won't accept three times, then sets it aside in its **Couldn't save** list and moves on. But while the device can't reach the server at all, or while its session has expired and nobody has signed in again, its changes wait, and so does the removal.
3. **A read-only link's viewer keeps what is already on their screen.** Revoking a link closes the page in their browser, but anything they already saw, copied or saved stays with them.
4. **Images kept for offline use stay until sign-out.** The app keeps copies of images and files it has shown, up to 200 MB, so pages open offline. When access to a page is taken away, the page's own copy is deleted, but those copies stay on the device until the person signs out, someone else signs in, or newer ones push them out. Online, the server is asked every time, and a refused file's copy is deleted.
5. **Text someone typed but couldn't save** after losing edit access is shown back to them on their own screen, so their work isn't lost. It never reaches the page.

## Where to go next

- [How removal and these limits were designed](design/m2-sync.md), and the decision behind them ([0006](decisions/0006-row-sync-powersync.md), condition 4).
- [Which tests show each of these rules](design/m2-acceptance.md), [those for databases](design/m3-acceptance.md), [those for search, favorites, link cards, templates and the installed app](design/m1b-acceptance.md), and [those for AI, tokens, MCP and connected apps](design/m6-acceptance.md).
- [How AI and MCP were designed](design/m6-ai-mcp.md), and the decisions behind them: [0077](decisions/0077-anthropic-sdk.md) to [0086](decisions/0086-agent-activity-list.md).
- What a guest's formulas may learn: [decision 0053](decisions/0053-formula-graph-status.md) and [formula semantics](design/formula-semantics.md), section 12.
