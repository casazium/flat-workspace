# 0126: The visual foundation

- Status: accepted
- Date: 2026-12-21
- Plan: [UI polish](../design/ui-polish.md), step 3

## Context

The app had never had shared design decisions. It used 13 text sizes, raw browser buttons beside styled ones, blue browser links at 1.9:1 in dark mode, input borders at 1.35:1, and symbols such as ▦ and ☰ that each system's fonts draw differently. The sign-in page never said which product it was.

## Decision

- **Colours have names, at the top of `styles.css`.** New beside the present ones: `--surface` (the sidebar), `--hover` (under the pointer, or chosen), `--control` (a control's edge, at least 3:1) and `--caution`. Shadows and the shade behind a dialog have names too (`--raised`, `--lifted`, `--scrim`). No rule below uses a raw colour, except the six option colours, which keep their light and dark pair together.
- **Text is 12, 14, 16, 18, 24 or 32px**, and 26 for a phone's page title. Screens have 24px titles and sections 18. A page's own text keeps its sizes, and so does code in it.
- **Corners are 6px on controls, 8 on cards and menus, 12 on dialogs,** and 3 on what is smaller than a line of text.
- **Buttons come in five kinds.** Outlined is the default. `primary` is filled green, for the one main step of a screen or dialog. `risky` is outlined red and opens the way to losing something. `danger` is filled red and is the last step that loses it. `link` is quiet. They are 32px high, and 44 on touch.
  - Forms that share a screen with others like them (comments, a property's menu, the selection toolbar) have no filled button.
  - Where staying safe is the other choice, as in signing out with unsent changes, only the losing step is filled.
- **Fields are 16px on touch.** A phone's browser zooms the page in on anything smaller.
- **The focus ring is 2px of green** on everything that can be pressed or typed in. The page's title and text keep the cursor alone, as before.
- **The base rules carry no weight** (`:where()`), so a screen's own rule wins over them. The filled and red buttons and the icons' size are the exceptions.
- **Dropdowns are drawn here, arrow included.** Safari keeps its own at its own height, 23px on a phone. A table's cell keeps the browser's.
- **Icons are our own, drawn as SVG** in `ui/Icon.tsx`. None is copied from a set, so there is no licence to check. They are hidden from screen readers. The drag handle in `packages/editor` draws the same six dots itself, because that package has no part in the app's components.
  - "+ New page" and the like keep their typed plus: it is part of the words. Step 4 replaces those buttons.
- **Signing in, joining, agreeing to the terms and connecting an app name the product** beside the installed app's mark. Both are drawn from the same numbers (`PRODUCT_MARK`).

## Consequences

- `styles.test.ts` fails on a text size, corner or raw colour outside these, on a colour name that doesn't exist, and on words or control edges with too little contrast in either theme.
- AI and Tokens have a first-level heading, as the other screens do, and Tokens' sections are second-level.
- A view's tab is named "All", not "▦ All", and a row's way back is "Back to Tasks".
- Still to come in step 4: the sidebar's buttons and links, the page header and the list of settings.
