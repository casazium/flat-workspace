# 0071: Text not yet sent outlives an app update, and signing out asks about it

- Status: accepted
- Date: 2026-12-12
- Evidence: `apps/web/src/offline/local.ts`, `workspace/PageEditor.tsx`, `workspace/Workspace.tsx` and their tests (`Workspace.sweep.test.tsx`, `PageEditor.offline.test.tsx`)
- Changes: the local copy (M1 plan, step 8) and [0041](0041-sweep-page-copies.md), which marks copies holding edits the server hasn't saved

## Context

Each page is kept on the device in a copy named by the person, the document schema's fingerprint and the page. An independent review found two ways to lose what someone wrote offline, and a second one a third, none of them said anywhere:

- **An update with a new schema.** Every copy made under another fingerprint was deleted when the workspace opened, whether or not it held unsent edits. Two releases since M2 changed the schema.
- **Signing out.** It asked first about waiting changes to rows, but not about page text, and then deleted it.

- **A refusal of edits from an earlier opening of the page.** [Decision 0043](0043-stale-refusals.md) has the editor reconnect quietly when the page service refuses a page that holds no change made since it was opened. Edits made offline before the page was closed and opened again look the same. Three reconnects used up the service's limit of refusals, its answer to that ("too many", 4429) was read as access lost, and the copy was deleted with no text offered.

## Decision

- **A copy with unsent edits is never deleted for its schema.** When its page is next opened, what it holds is merged into the page's current copy, marked unsent, and sent like any offline edit. Only then is the old copy deleted.
- **If it can't be merged,** because the result isn't valid under the new schema, its text is offered in the page to download or copy, as after a refusal. The copy stays until the person dismisses that, and is offered again whenever the page opens.
- **A copy that was marked when the page opened is this device's work.** The first refusal of it offers its text.
- **"Too many" isn't "no access".** The page says the server takes no edits to it for a few minutes, and keeps what the device has. A read-only link says too many people have the page open, which is the other reason for that answer.
- **Signing out counts pages with unsent text** along with waiting changes, names those pages, and says that opening one online sends it.

## Consequences

- Text waits until its page is opened, as any offline edit to a page does. Nothing sends it in the background.
- Changing the schema still isn't free: an older page service refuses what a new one adds, and a server rolled back would repair those blocks away. A schema change needs two releases, the first only accepting what's new.
- A tab still running the version before an update keeps its edits only in memory once a newer tab has taken its copy. They are sent while it is connected; closed offline, they are lost. This was so before.
- Signing in as someone else still deleted the previous person's waiting changes other than page text, until [0121](0121-changes-wait-for-their-owner.md).
