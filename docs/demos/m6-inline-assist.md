# M6 demo: inline assist

The first part of M6: AI that rewrites, shortens, fixes, summarizes, translates or continues text you select. You play **Olu** (owner) and **Mel** (member).

## Set up

As in the [M2 demo](m2-sync.md#set-up). For real answers, start the server with `AI_ANTHROPIC_KEY` set ([sign-in.md](../deploy/sign-in.md#ai)). Without one, start it with `AI_STANDIN=on` (development only): it answers with your selection in capitals, a few letters at a time, and `[[slow]]` in the selection slows it down. To try a workspace's own key, set `AI_KEY_KEY` too (`openssl rand -base64 32`).

Free has no managed AI (M7 PR 1), so put the workspace on Team first: `pnpm --filter @workspace/server admin plan <workspace> team`. Make a page **Plan** with a few lines, and invite Mel as a member.

## Script

1. **Switch it on.** As Olu, open **AI** below the page list. A workspace made before this release has AI off: switch it on. It shows **Managed by us**, the model (Claude Opus 5.5), this server's cap of $10 a month for a workspace, and an empty month.
2. **Ask.** On **Plan**, select a sentence. **Ask AI** and **Comment** appear beside it. Choose **Ask AI** (or press Ctrl+J, Cmd+J on a Mac, which opens the panel with its first choice ready for the keyboard): the panel says the answer comes from Claude, through the workspace's managed AI. Choose **Improve writing**. The answer streams into the panel; the page doesn't change.
3. **Accept, undo.** Choose **Accept**: the sentence is replaced, and Mel sees it at once. Press Ctrl+Z (Cmd+Z on a Mac) once: the old sentence is back.
4. **Below.** Select a paragraph and choose **Summarize**: the button says **Add below**, and the summary goes under the paragraph, with a note saying so.
5. **From a line.** On an empty line under some text, type `/ai` and press Enter (Ask AI is last in the "/" menu, so "/" then Enter still makes Text). The panel opens on the text above; choose **Continue writing**.
6. **Stop.** Ask again (with `[[slow]]` in the selection, on the stand-in) and choose **Stop** while it streams. What came stays in the panel; **Discard** leaves the page as it was.
7. **Someone else's words.** Ask about a sentence with `[[slow]]` in it, and while it streams, Mel types a word inside the sentence. **Accept** puts the answer below, saying the text changed while the answer was written: Mel's word is never overwritten.
8. **Mel.** As Mel, **AI** isn't below the page list, and opening the AI screen (the address `/ai`) says only owners and admins manage AI. Mel can still ask on pages Mel can edit.
9. **The month.** As Olu, open **AI** again: the requests are counted, by person, and **Download as CSV** saves them.
10. **Switched off.** With Mel's page open in another window, switch AI off. Once Mel's window comes back to the front, Mel's toolbar shows only **Comment**, and Ask AI isn't in the "/" menu. (A panel Mel already had open says AI is off when Mel asks, and the toolbar updates.)
11. **Offline.** Turn AI back on, then turn the network off: **Ask AI** stays in the toolbar, greyed out, saying AI needs a connection.

## What to check

- `SELECT state, reserved_micros, charged_micros FROM app.ai_usage ORDER BY id` shows a row for every request. Each finished answer is `settled` below its reservation. The stopped one is `charged` at its reservation.
- On a phone (375 px), the toolbar sits at the bottom of the screen and the panel is a sheet, with the selection still visible above it.
- With a workspace's own key (step 1, **Your own Anthropic key**), Olu's Private pages ask before anything is sent from them; `SELECT encode(sealed_key, 'escape') FROM app.ai_setting` shows no `sk-`.
