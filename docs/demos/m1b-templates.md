# M1b demo: templates

The fourth part of M1b: starting a page from one of ten templates. You play **Ada** (member) and **Gus** (guest).

## Set up

As in the [M2 demo](m2-sync.md#set-up), with a new workspace that has no pages yet, and Gus invited as a guest.

## Script

1. **An empty workspace.** As Ada, open the new workspace. Instead of an empty page, it offers **Start a page**: **Blank page** first, then the ten templates, each with a line about it.
2. **Project tracker.** Choose it. "Making a copy…", then the page opens: a short how-to and links to two databases, **Projects** and **Tasks**. Open **Projects**: two projects, Ada as their lead, dates counted from today. **Number of tasks** shows 3 and 1, and **Days left** counts down to each target date. Open **Tasks**: each task names its project, and the board groups them by status. Open a task, remove its project and pick the other one: both counts change. Move a task to **Done** on the board: it is no longer **Overdue**.
3. **From the sidebar, into Private.** Choose **New** beside Pages, then **From a template**, set **Put it in** to **Private (only you)**, and choose **Meeting notes**. It opens with today's date and Ada mentioned, and it's listed under Private.
4. **Inside a page.** Open a page (not a database), choose **New**, then **From a template**: **Put it in** also offers **Inside** that page. Choose **Team handbook**: it goes inside, with its three pages under it.
5. **A blank page needs no template.** **New**, then **New page**, makes a blank page as before, offline too.
6. **Offline.** Turn the network off and open the picker. The templates are off, with "Templates need a connection to the server. A blank page works offline." **Blank page** still works. Turn the network back on.
7. **A lost answer.** `apps/web/e2e/templates.spec.ts` ("an answer lost on the way back…") checks this exactly: the server makes the copy, and its answer is dropped. By hand, in an empty workspace: throttle the network in the browser's developer tools, choose **Decision log**, and switch to Offline before the answer arrives. It says it wasn't copied, and stays on the picker even when the copy arrives by sync. Go back online and press **Try again**: the copy the server made opens, and the workspace has one Decision log, not two. (Choosing another template or place first makes it a new request.)
8. **Gus.** As Gus, there is no **New** menu, and an empty workspace shows him what it did before.

## What to check

- `SELECT template, destination, page_id FROM app.template_request ORDER BY created_at` lists one row per copy, with its template and place. Step 7 added one row, not two.
- Every page of a copy is in the same section as its top page: for step 4's Team handbook, `SELECT title, scope, parent_id FROM app.page WHERE title IN ('Team handbook', 'About the team', 'How we work', 'Tools and accounts')` shows four pages in `workspace`, the three under the handbook.
- `SELECT count(*) FROM app.relation_edge` grows by 8 for a Project tracker: four links, each mirrored for the way back.
