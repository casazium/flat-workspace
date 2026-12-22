# 0130: Tables edited by clicking

- Status: accepted
- Date: 2026-12-22
- Plan: [UI polish](../design/ui-polish.md), step 5; [its details](../design/ui-step-5.md)
- Changes: a mouse click only selected a cell, and a double-click opened it

## Context

Three reviews of the app found that clicking a cell seemed to do nothing, that a property's settings opened in a far corner, that a card's values had no names, and that an option's colour couldn't be chosen.

## Decision

- **A click opens a cell,** with a mouse as with a finger. Leaving a cell as it was writes nothing: with cells this easy to open, saving each one would cut times off dates and lose values kept from a type change.
- **The selected and the open cell are a row and a property, not a place.** Saving a value can move its row in a sorted view. While a cell or its list is open, or a press is under way, the rows also keep the order they were drawn in, so a click lands on the row it was aimed at.
- **A value that can't be saved keeps its cell open,** with the reason beside it, rather than being lost to the next click.
- **Options and people are chosen from a list by the cell** (`OptionPicker`), an ARIA combobox. A new option is made only by the line that says so, or by Enter when no choice starts with what was typed.
- **Settings open beside what opened them** (`ui/Popover.tsx`); on a phone they fill the screen. Our own code rather than a library: the placing is shared with the menu ([0128](0128-one-sidebar-one-settings.md)).
- **An option's colour is one of the six tints of [0124](0124-everyday-steps-that-seemed-broken.md), stored by name** in the option's `color`, which the schema already had. An option without one still takes the colour of its place. Removing an option stores the others' colours first, so they don't change.
- **Changes to a property are functions of what the device holds** (`editProperty`), run in the write's transaction and checked against the schema, so two quick changes both stay and none can make a property unreadable.
- **A card names its values, and shows worked-out ones** (relations, formulas, rollups) as well.

## Options considered

- **Click to select, click again to edit.** Safer for someone who only reads, but it was the fault people met first, and a phone already opened cells with one tap.
- **The browser's own dropdown for a select.** It can't show colours, search, or make an option.

## Consequences

- Boards with relations, formulas or rollups show them on cards from now on, until they're unticked under "Shown properties".
- To select a cell without opening it, use the arrows, or click it and press Escape.
- **Known limit:** a property is still sent whole. If one person changes a colour offline while another adds an option, the last to arrive wins and the other's option goes, its cells set aside. That was so before, but there are more ways to change options now. Sending option changes one by one needs the server.
