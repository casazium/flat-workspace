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
- **A page's history goes with editing it.** Everyone who can edit a page can read its old versions, kept for 30 days, and put one back. People who can only view or comment, and a link's viewers, get none of it. So text taken out of a page can still be read by its editors until its versions expire, including people given edit access later, and everyone in the workspace once a Private page is moved out of Private. To leave text behind for good, copy what you want to keep into a new page. Deleting a page deletes its versions.
- **Read-only links** need no account, and show a page's text only, never a database's rows. A viewer sees the page live but sees nobody's presence, and nobody sees theirs. Links can be revoked one by one, or turned off for the whole workspace by an owner or admin. A link lasts as long as its maker's membership: when they leave, are removed or become a guest, their links stop working, unless the owner or admin removing them chooses to keep them.
- **Favorites are each person's own.** Nobody else sees what someone starred, owners and admins included. A star is deleted when its person loses the page.

## Uploads and imports

What the workspace accepts, where it keeps it, and what an imported file can and can't do.

- **Who can upload.** People who can edit a page can add images and files to it: members, and guests with edit access to it. Only members can import, and an import writes as them, through the same checks as their own edits.
- **How much.** A file is at most 25 MB, and a workspace holds 2 GB of files unless its operator sets another limit; the same file uploaded twice counts once. An export to import is at most 500 MB and 5,000 files. It counts against the same storage while the import runs, and is deleted when the import ends, whether it finished, failed or was cancelled.
- **Where files live.** On the server's disk, under a folder per workspace named by a hash of the workspace, by each file's content hash. Workspaces never share a stored file, so one can't learn what another holds. A daily sweep deletes the files of pages that are deleted for good. A file taken out of a page that stays is kept, since page history can bring it back: people who can read the page can still open its address, and it still counts toward the workspace's storage.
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
- **Imports never fetch titles.** Their cards keep their addresses until someone presses **Get title**.
- **Turning it off.** Whoever runs the server can set `LINK_PREVIEWS=off`; cards then show the site's name and their address. **Get title** still shows on pages people can edit, and always finds nothing.

## What leaves in email and Slack

- **What's in an email.** If a mention, reply or comment is still unread in the app after 10 minutes, we email the person it's for: who wrote it, the page's title, up to 300 characters of it, and links. It goes to the address they sign in with, through our mail provider, Postmark, which keeps a copy for a while (decision 0018).
- **Who gets it.** Only someone who can read the page when the email is written. If they lost access, read it in the app, or the page went to the trash, it isn't sent. One guest is never named to another. An email already sent stays in their mailbox when access is taken away; we can't take it back.
- **Turning it off.** Each person chooses for each workspace, in their inbox or with the unsubscribe link in any of these emails, which needs no sign-in. That link can do nothing else. Someone who is forwarded the email could use it, and nothing more: opening the page still needs the person's own account.
- **Slack, if you connect it.** Only an owner or admin can connect a workspace to a Slack team, and any of them can end it. From then on, people get the same things in a direct message in Slack, under the same rules: after 10 minutes unread, checked again for access, up to 300 characters, and a choice of their own in the inbox. It is on for everyone in the workspace until they turn it off, guests included, if their address is in that Slack. Slack then holds those messages under your team's own rules there, and we can't take them back.
- **What our Slack app may do.** Send messages as itself, and look people up by email address. To find someone, we send Slack the address they sign in with here. The app can't read messages, channels or files.
- **The key to your Slack.** Slack gives us a token for your team. We keep it encrypted, with a key that isn't in the database, and never send it to a browser. Disconnecting deletes it and tells Slack to cancel it, unless another workspace here uses the same Slack team; Slack's token is shared between them, and is cancelled when the last one disconnects.

## What removing access does

When you remove someone from a workspace, stop a share, lower someone from edit to view, revoke a link or turn links off:

- **Open pages close or become read-only at once.** The server closes the affected connections as soon as the change is saved. Someone lowered from edit to view keeps the page open read-only. If they had typed something that wasn't saved yet, the app offers them that text to copy; it isn't saved to the page.
- **The pages leave their devices,** and so do databases: their rows, values, links and formulas. The app keeps a copy of the workspace on each device, so it opens instantly and works offline. When the device next connects, the server tells it what it may no longer hold, and the app deletes those pages, their text, the databases' rows and the people's names from the device. This also happens when the app was closed at the time: it deletes them the next time it opens and connects.
- **Signing in as someone else on the same browser** deletes the previous person's copies, except for text they wrote on pages in the last 30 days that never reached the server. Their other changes still waiting to be sent (comments, names, rows and cells, new pages) are deleted with the rest.
- **The installed app is the same app,** with the same copies on the device under the same rules. On an iPhone or iPad its copies are apart from Safari's, so signing out of one leaves the other. Signed in there, the app asks the browser not to clear its copies by itself; removing access and signing out delete them all the same.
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
- [Which tests show each of these rules](design/m2-acceptance.md), and [those for databases](design/m3-acceptance.md).
- What a guest's formulas may learn: [decision 0053](decisions/0053-formula-graph-status.md) and [formula semantics](design/formula-semantics.md), section 12.
