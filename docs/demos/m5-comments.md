# M5 demo: comments, notifications and page history

The M5 demo: a team discusses a page where its text is, the people concerned hear about it, and a page that goes wrong is put back. You play **Olive** (owner), **Max** (member) and **Gil** (guest), in three browser profiles, as in the [M3 demo](m3-databases.md).

## Set up

As in the [M2 demo](m2-sync.md#set-up): Postgres, the migrations, PowerSync, the three services, and an owner's invite for Olive. As Olive, invite Max as *member* and Gil as *guest* on **Members**. In development, email goes to the mail file the M2 demo shows how to follow, rather than being sent.

For Slack, the server needs a Slack app: see [sign-in.md](../../deploy/sign-in.md#slack). Slack only sends people back to an https address, so show step 6 on staging.

## Script

1. **Comment on text.** As Olive, make a page **Plan** with a few paragraphs. Select a sentence, choose **Comment**, and write "Is this still right?". The sentence is highlighted for Max too. Max replies. As Max, edit the paragraph around it: the highlight stays on its words. Olive chooses **Resolve**.
2. **A guest who comments.** As Olive, share Plan with Gil at *comment*. Gil can reply and start threads, and can't change the page. Change Gil to *view*: the threads stay, and the reply box goes. Change it back to *comment*.
3. **Mention someone.** As Olive, type `@`, choose Max and go on writing. About two seconds after Olive stops, Max's **Inbox** counts 1. Opening it goes to that block. Mention Max in a comment too: that opens its thread.
4. **Someone who can't see the page.** As Olive, make a page **Budget** and mention Gil. Gil isn't told. Olive sees that Gil can't see this page, with **Share** beside it.
5. **Email.** Mention Max, and leave it unread for 10 minutes. One email has everything unread, with links. Its unsubscribe link works without signing in, and the checkbox in Max's inbox turns off.
6. **Slack** (staging). As Olive, choose **Connect Slack** on **Members**, and **Allow** in Slack. Max's inbox now offers **Message me in Slack**, already on. Mention Max and wait 10 minutes: one direct message, with who, the page, an excerpt and a link. On **Members**, **Disconnect** ends it, and the choice leaves Max's inbox.
7. **Put a page back.** Edit Plan for a while, then leave it for 10 minutes. Delete half of it. Choose **⋯** over the title, then **History**: each version says when, why it was kept and who edited. Open one: what changed since is marked. Choose **Restore this version** with Max looking at the page: it changes as Max watches. The version kept just before undoes it. The comment on restored text finds its words again.
8. **Take it back.** As Olive, stop sharing Plan with Gil. The page, its threads and Gil's notifications about it leave Gil's open app. Nothing more about it is emailed or sent to Slack.

## What it doesn't show

- **Which tests show each item, and the timings:** [the acceptance list](../design/m5-acceptance.md).
- **What leaves the workspace in email and Slack:** the [security page](../security.md#what-leaves-in-email-and-slack).
