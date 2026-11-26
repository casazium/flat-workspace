# Partial mounting of long pages

Status: **draft for M1 step 9**, written alongside step 5 so the steps in between don't assume a full mount ([M1 plan](m1-editor.md); [decision 0005](../decisions/0005-editor-tiptap.md), condition 1).

## The problem

Spike A mounted a 5,000-block page in about 450–580 ms to interactive on a phone-class CPU (4× throttle), against a 400 ms target. Most of the cost is building ProseMirror's DOM, then layout. Building the document model from Yjs is the smaller part. The cached-HTML first paint (step 8) shows the page in about 28 ms, but the page isn't editable until the mount finishes.

## Options

| Option | How it works | Cost | Risk |
| --- | --- | --- | --- |
| **A. A window of the document** | ProseMirror holds only the blocks near the viewport; the binding maps that window to the Yjs body | Largest: a custom Yjs binding instead of y-prosemirror's | Selections, undo and remote edits that cross the window's edge |
| **B. Dormant blocks** (recommended) | ProseMirror holds the whole document, but top-level blocks far from the viewport render through a light node view: their plain text in one `div`, sized by `content-visibility: auto`. A block wakes into its full rendering as it nears the viewport or the selection | Medium: one plugin, node views and a wake scheduler | Small: the model, the Yjs binding and undo are unchanged |
| **C. Mount later** | Keep the cached HTML up and mount in idle time | Small | Doesn't fix the cost: typing early still waits for the whole mount |

**Recommendation: B.** It cuts the largest cost, building the DOM, without touching the data path: the gate, the store, block ids and undo all see the same document. Dormant text stays in the DOM, so the browser's find still works.

## Design for B

- **Unit: a top-level block.** Every block already has an id (step 5), so a dormant block is a key in a set. Nested content wakes with its top-level block.
- **Asleep by default past a budget.** On mount, the first blocks up to a size budget (about 200 blocks, tuned by the benchmark) and every block holding the selection render fully. The rest are dormant.
- **Waking.** An `IntersectionObserver` with a generous root margin, around two screens, wakes blocks before they scroll into view. Moving the selection into a dormant block wakes it first, from a plugin's `appendTransaction`, so arrow keys and clicks land in real content. A wake changes node views only; it never writes to the document or to Yjs.
- **Remote edits** to a dormant block update its plain text in place. Its node view's `update` returns true without building ProseMirror DOM.
- **Copy, search and export read the model,** never the DOM, so dormant blocks are complete everywhere except on screen.
- **Going back to sleep** is optional for M1. Pages that are scrolled a long way may sleep again blocks several screens away, if the memory measurements call for it.

## Rules for steps 5–8 so this stays possible

1. Nothing reads document content from the editor's DOM. Use the ProseMirror model or the Yjs body.
2. Node views must render correctly from scratch at any time. A wake recreates them.
3. Decorations, such as carets, comments and search highlights, must tolerate a block that isn't rendered: they appear once it wakes.
4. The cached first paint (step 8) and the dormant rendering use the same plain-text form, so waking doesn't shift the layout.
5. Measure with `spikes/editor-bench` on the 5,000-block fixture, at 4× throttle in Chromium and WebKit.

## Acceptance (step 9, time-boxed to 15 days)

- A 5,000-block page is interactive in under 400 ms at 4× throttle in Chromium. Interactive means typing in the first block is reflected within one frame.
- Typing, Enter, arrow keys, select-all with copy, undo, and remote edits across dormant blocks behave as on a fully mounted page. The editor-bench browser tests run with dormancy on.
- If the target can't be reached within the time box, decision 0005's "Revisit if" applies, and M1 ships on the full mount, as the product owner agreed.
