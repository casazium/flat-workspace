# 0071: Text not yet sent outlives an app update, and signing out asks about it

- Status: accepted
- Date: 2026-12-12
- Evidence: `apps/web/src/offline/local.ts`, `workspace/PageEditor.tsx`, `workspace/Workspace.tsx` and their tests (`Workspace.sweep.test.tsx`, `PageEditor.offline.test.tsx`)
- Changes: the local copy (M1 plan, step 8) and [0041](0041-sweep-page-copies.md), which marks copies holding edits the server hasn't saved

## Context

Each page is kept on the device in a copy named by the person, the document schema's fingerprint and the page. An independent review found two ways to lose what someone wrote offline, neither of them said anywhere:

- **An update with a new schema.** Every copy made under another fingerprint was deleted when the workspace opened, whether or not it held unsent edits. Two releases since M2 changed the schema.
- **Signing out.** It asked first about waiting changes to rows, but not about page text, and then deleted it.

## Decision

- **A copy with unsent edits is never deleted for its schema.** When its page is next opened, what it holds is merged into the page's current copy, marked unsent, and sent like any offline edit. Only then is the old copy deleted.
- **If it can't be merged,** because the result isn't valid under the new schema, its text is offered in the page to download or copy, as after a refusal.
- **Signing out counts pages with unsent text** along with waiting changes, names those pages, and says that opening one online sends it.

## Consequences

- Text waits until its page is opened, as any offline edit to a page does. Nothing sends it in the background.
- Changing the schema still isn't free: an older page service refuses what a new one adds, and a server rolled back would repair those blocks away. A schema change needs two releases, the first only accepting what's new.
- Signing in as someone else still deletes the previous person's waiting changes other than page text ([security.md](../security.md)).
