# M3 demo: databases

The M3 demo: a database is a page holding rows, shown as a table or a board. It has typed properties, filters and sorts, relations, rollups and formulas. It syncs between browsers, works offline, and the server decides who sees and changes it. You play an owner, a member and a guest: **Olive** (owner), **Max** (member) and **Gil** (guest). As in the [M2 demo](m2-sync.md), use three browser profiles, or windows of different browsers, so each person has their own copy of the workspace.

## Set up

As in the [M2 demo](m2-sync.md#set-up): Postgres, the migrations, PowerSync, the three services, and an owner's invite for Olive. Then, as Olive, make an invite on **Members** for Max as *member* and one for Gil as *guest*, and open each in its own window.

## Script

1. **A table.** As Olive, choose **New** beside Pages, then **New database**, and name it **Projects** in its title. Add two rows with **+ New row**, **Apollo** and **Gemini**. Choose **Add a property**, name it **Budget**, set **Type** to *number* and choose **Add property**. Double-click a Budget cell, type a number and press Enter. Max opens Projects and sees the same table. The sidebar lists the database, never its rows.
2. **Every type.** Make a second database, **Tasks**, with three rows. Add a property of each type: text, number, *select* (**Status**), multi-select, date, checkbox, person, URL. In a select cell, typing a new option's name adds the option. Open a row with the button beside its name: its properties show above its page, which holds text like any page.
3. **Relations and rollups.** In Tasks, add a property **Project**, of type *relation*. **Links to** is *Projects*, and **Its name there** is **Tasks**. Double-click a Project cell, tick **Apollo** and choose **Done**. Do the same for a second task. In Projects, the **Tasks** column lists both. Add a *rollup* there, **Task count**, that reads the Name and then counts: Apollo shows 2.
4. **A formula.** In Tasks, add a property **Score** of type *formula*. In its editor, type a formula over Tasks' properties, such as `LEN([Name]) * 10`. The preview shows its result as you type, and the editor names any mistake. Choose **Save formula**. Every row's Score shows, for Max too. The server stores the formula by property id, so renaming a property keeps it working.
5. **Views.** In Tasks, choose **Filter**, then **+ Add a filter**: Status, *is*, one option. Choose **Sort**, then **+ Add a sort**, and set it to Score, descending. The view keeps them, and Max sees the same. Choose **+ Add a view**, then **▥ Board**: one column per Status option, plus No value. Drag a card to another column. Its Status changes, on Max's board too. On a phone-sized window, a long press lifts a card.
6. **Offline.** Turn off the network in Olive's and Max's windows. Edit different cells of the same row in each, and add a row in one. Turn the network back on: both edits survive in both windows. If both edit the same formula offline, the later one to arrive is kept for its author under **Someone else changed this formula**, to use or dismiss.
7. **Private.** As Max, choose **New private database** under **Private**. Olive never sees it, and no relation can link to it from the workspace.
8. **A guest.** As Olive, open Projects, choose **Share**, pick Gil with *view* access and choose **Share**. Gil sees Projects, its rows and its views, and can't change them. Gil's **Task count** shows 0 where Olive's shows 2: Tasks isn't shared with Gil, so none of its rows or links reach Gil's device. Share Tasks with Gil too: Gil's count becomes 2. Change Gil's access on Projects to *edit*, and Gil can add rows and change cells.
9. **Take it back.** Stop Gil's share on Projects: the database and its rows leave Gil's open app.
10. **Speed at size.** `pnpm --filter @workspace/web bench:databases` runs the 10,000-row timings on the end-to-end stack: opening a database, filters and sorts, a formula among them.

## What it doesn't show

- **Speed at size:** the 10,000-row results are in the [spike log](../spikes/spike-b-row-sync.md), section 11. Every filter and sort shows its result within 190 ms.
- **Which tests show each item:** [the acceptance list](../design/m3-acceptance.md).
- **What guests can and can't learn,** and what removing access does: the [security page](../security.md).
