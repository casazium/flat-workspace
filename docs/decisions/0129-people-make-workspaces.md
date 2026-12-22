# 0129: People make and rename workspaces themselves

- Status: accepted
- Date: 2026-12-22
- Plan: [UI polish](../design/ui-polish.md), step 4; [its details](../design/ui-step-4.md), "4b"
- Changes: workspaces were made only by the operator's `admin invite`

## Context

Nobody could make a workspace or change one's name in the app. Someone whose only workspace was deleted was left on a screen with nothing to do but wait for an invite. A workspace on Free costs storage, so there has to be a limit.

## Decision

- **Each person may have two workspaces on Free that they made** (decided 22 December 2026). `app.workspace.created_by` says who made one. One that is paid for, comped or deleted isn't counted, and neither is one they joined, were given, or that the operator made. One they made and left still is: giving workspaces away mustn't be a way round.
- **At most five on Free in 30 days, deleted ones counted.** A deleted workspace is kept for 30 days, so making and deleting over and over would otherwise hold any amount of storage.
- **`POST /api/workspaces`, not the upload queue.** The limits need an answer before there is anywhere to write, so making one needs the network. The app chooses the id and asks again with it after an answer that didn't arrive; the server answers with the workspace already made, under the name it was made with, even if another was typed since. An id that is someone else's is refused without saying whose.
- **Under the account's lock,** which joining takes as well, so requests at the same moment can't pass a limit together.
- **A rename is a change like any other:** a `PATCH` of `workspace.name` in the upload queue, by owners and admins. It works offline, and the last one wins.
- **A name is cleaned the same way everywhere** (`packages/schema/workspace-name`): accents composed, runs of spaces made one, characters nobody sees left out, 1 to 200 characters with something visible, no control characters or ones that reorder the text around them. The question before deleting a workspace compares names that way too.
- **`NEW_WORKSPACES=off`** turns making them off, for whoever runs a server for one team. `features` in `/api/account` says what the server can do, so an app newer than its server offers neither.

## Options considered

- **One per person, or any number.** One leaves no room to try something beside work; any number has no cost to whoever makes them.
- **Counting the workspaces someone owns.** Being made an owner of a third would then use up theirs.
- **A limit in 24 hours.** Five a day for the 30 days a deleted one is kept is 150.

## Consequences

- Sign-up is still by invite, but no longer only the operator's: anyone in a workspace can make one and invite people to it.
- A restored workspace, or a paid plan that ends, can put someone over two. Nothing is taken away; they can't make another until they're under.
- A workspace whose maker deletes their account stays, with no maker, and counts for nobody.
- Workspaces made before this have no maker, so everyone starts at none.
- Stripe keeps the name a customer had when it was made there.
