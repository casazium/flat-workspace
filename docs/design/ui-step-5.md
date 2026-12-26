# UI polish, step 5: databases

**Status:** built, 22 December 2026. Part of [UI polish](ui-polish.md); [decision 0130](../decisions/0130-tables-edited-by-clicking.md). One pull request, the web app only: no server change, migration or dependency.

## What it fixes

From the reviews: a click doesn't edit a cell (9); the property menu opens at the top right, away from its column; board cards show bare numbers and an unlabelled box; an option's colour can't be chosen.

## 1. One click opens a cell

- A click opens a cell for typing, as a finger's tap does now: values and the row's name, in the table. A checkbox still toggles; a double-click toggles it once, not twice. Formulas and rollups are only selected, and so is everything for a viewer.
- A press on something inside the cell (Open, ×, the drag handle, a link) does only that. A web address leaves room beside its link, so there is somewhere to click to edit it. A press that selects text opens nothing.
- **Opening and leaving a cell writes nothing unless the text changed.** Today leaving always saves. With a click that opens, going across a table would write every cell touched, cut a date's time off, and throw away a value kept from a type change.
- **Leaving a cell with the mouse doesn't take the keyboard back to the table.** Enter and Escape do.
- **The open cell and the selected one are a row and a property, not a place in the table.** In a sorted or filtered view a saved change moves rows. By place, what was typed next would go to whichever row had moved there. The rows also keep their order while a cell or its list is open and while a press is under way, so a click lands on what was under it.
- A value the type can't hold keeps its cell open, with the reason beside it, when another cell is clicked: today what was typed is lost. It stays open when scrolled out of sight. A date typed halfway counts as one, rather than clearing the date.
- Delete also clears a value kept from a type change, which only opening and leaving the cell did before.
- Open stays beside a name being typed, on a computer.
- Escape goes back to the selected cell, so the arrows, Delete, and Alt with an arrow work as now.

## 2. A list for choosing

Select, multi-select and person cells open a list by the cell (`OptionPicker`), in the table and above a row's page, in place of a text field with the browser's suggestions and the browser's dropdown.

- A field to search in, and the choices below it, options in their colours, the present one ticked. It follows the ARIA combobox pattern: arrows move, Enter takes, Escape closes.
- Searching ignores case and accents. Exact names come first, then names and words that start with what was typed, then the rest. Enter takes the first, unless nothing starts with it: then it takes **Make “name”**, offered last for a name no option has, so "Done" never chooses "Not done". Enter that ends a Japanese or Chinese word chooses nothing.
- A select and a person close on a choice. **No value** is offered when there is one to clear. A multi-select stays open; each choice is written at once, added to or taken from what the device holds, leaving out options that no longer exist (the server refuses a cell with one).
- Names with commas can be chosen, which the comma-separated text couldn't do.
- Leaving with text in the search field writes nothing.
- With a finger, the list takes the keyboard's place: the search field is there, but the phone's keyboard comes up only when it's tapped.
- It is drawn by the table, not in the cell, or choosing would count as a click on the cell.

## 3. Panels open where they were asked for

`ui/Popover.tsx`: a small dialog beside what opened it. The property menu opens under its column's heading, New property under its "+", a relation's rows and the option list by their cell.

- It stays inside the window, over its button where there's no room below, and follows as the page or the table scrolls. If what opened it is no longer drawn (a column scrolled far away), it stays where it was.
- On a phone it fills the screen, as these panels do today.
- Escape closes it and gives the keyboard back, wherever the keyboard is by then. A press outside closes it, and the press does what it would have done; the keyboard leaving doesn't (Safari's buttons don't take it). Tab stays in it.
- What opened it counts as inside, and the second click of a double-click does nothing.
- A menu opened from it (a colour) is part of it: using that doesn't close it, and its Escape closes only the menu.
- A property just added is scrolled into view, then its menu opens under it.
- The formula editor stays as it is: it is wide, and is also opened from a notice.

## 4. The property menu

- **The name saves on Enter, on leaving the field and on closing with a press outside.** "Save name" goes. Escape drops it. A name that can't be used says why, and a press outside leaves the menu open on it.
- **Options:** each has a colour button (a menu of the six colours, the present one ticked), its name, which can be changed, and Remove. An option's name is trimmed, has something in it, is at most 200 characters and differs from the others; a blank one would make the whole column unreadable.
- Removing an option keeps the others' colours. One without a stored colour gets it from its place, so today removing the first recolours the rest.
- **Changes build on the device's copy, not on what was on screen** (`editProperty`, a change made inside the transaction and checked against the schema before it's written), deleting, restoring and changing the type included. Leaving the name and pressing Remove are two writes in one click: today's whole-property write would have the second undo the first.

## 5. The board

- A card's values have their property's name beside them.
- Formulas, rollups and relations show on cards when they have a value. They could be ticked in "Shown properties" but never appeared.
  Boards that have any will show them from now on, until they're unticked.
- A screen reader hears a card's values with its name.
- A column's heading is its option in its colour.
- **Edit options** after the last column opens the options of the property the board groups by. The hint for a board with none says to use the property menu, which a board doesn't have.

## Known limit

A property is still sent whole. If one person changes a colour offline while another adds an option, the one that arrives last wins and the other's option goes, its cells set aside. It was so before, but there are more ways to change options now. Sending option changes one by one needs the server: a follow-up.

## Not in this step

Filters and sorts, column widths (since built, [decision 0161](../decisions/0161-column-widths.md)), wrapping, dragging columns, an undo for a removed option.

## Tests

Unit tests for each part in the three suites; a browser spec, `tables.spec.ts`, in all four browsers: click, type, click the next cell, and the values reach the server; clicking across cells queues nothing; the menu is by its column and inside the window at 800 px and on a phone; colours chosen on one device show on another; cards show names. The faults above are each tested by breaking the code.
