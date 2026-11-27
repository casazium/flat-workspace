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

## Progress (2026-11-26)

Built as designed, with two changes found while building it:
- **Blocks start awake until the real body arrives.** The editor starts on a placeholder that the Yjs binding replaces, so the long-page decision waits for the first document change.
- **Dormant blocks are marked, not awake ones.** Marking awake blocks made each node view look up its own position, which is linear in the page's length, so mounting was quadratic. A profile showed about 150 ms in that lookup on 5,000 blocks.

Partial mounting is in `packages/editor` as `PartialMount`, tested for waking, edits, selection, copying and ids, and wired into `editingExtensions`. It is **off by default** until it measures faster.

Measurements: 5,000 blocks, 4× CPU throttle, Chromium, 5 runs, median / p90 interactive.

| Mode | First run | Second run (load average 11–15) |
| --- | --- | --- |
| Full mount | 786 / 805 ms | 677 / 688 ms |
| Full mount, content-visibility | 616 / 628 ms | 571 / 3,138 ms |
| Cached first paint, content-visibility | 529 / 535 ms | 719 / 906 ms |
| Partial (awake marks, quadratic) | 634 / 652 ms | (not rerun) |
| Partial (dormant marks), content-visibility | (not run) | 646 / 693 ms |

**Neither run is trustworthy.** A self-hosted GitHub Actions runner was running another project's tests on this machine at full CPU during the second run, and likely during the first: decision 0005 measured the full mount at 450–580 ms.

**Quiet-machine re-measurement (2026-11-27).** The `license` runner was paused, the other three self-hosted runners were idle (no jobs ran), and the load average was 2.5–2.9. Same setup, two runs of five:

| Mode | Interactive, median / p90 | Build editor | Layout and paint |
| --- | --- | --- | --- |
| Full mount | 566 / 637 ms; 576 / 588 ms | 263 ms | 190 ms |
| Full mount, content-visibility | 435 / 475 ms; 431 / 437 ms | 190 ms | 135 ms |
| Cached first paint, content-visibility | 487 / 531 ms (first paint 30 ms) | 188 ms | 149 ms |
| Partial | 700 / 722 ms; 649 / 676 ms | 440 ms | 132 ms |
| Partial, content-visibility | 532 / 568 ms; 547 / 622 ms | 332 ms | 89 ms |

Partial mounting was **slower** than the full mount with content-visibility, by about 100 ms: it cut layout and paint by a third (135 to 89 ms), but building the editor rose from 190 to 332 ms.

**The cause, from a profile.** Each dormant block carried a node decoration, 4,800 of them on this page. ProseMirror keeps a node's decorations in one list and scans the whole list once per child, both when building the set (`takeSpansForNode`) and when rendering (`DecorationSet.forChild`), so the cost was quadratic: about 195 ms of the build, at a 4× throttle.

**The fix.** Sleeping blocks are now a set of block ids in the plugin state. A node view checks its own id, in constant time, and the transaction that wakes a block gives it a node decoration for that one update, so ProseMirror redraws just that block; the next transaction drops it. One behaviour changed: a remote edit to a dormant block no longer wakes it, since the block keeps its id; it shows the new text, still dormant. Blocks without an id never sleep.

**After the fix (2026-11-27, load average 2.7–5, no runner jobs).** Same setup, five runs:

| Mode | Interactive, median / p90 | Build editor | Layout and paint |
| --- | --- | --- | --- |
| Full mount | 592 / 685 ms | 283 ms | 189 ms |
| Full mount, content-visibility | 424 / 432 ms | 184 ms | 129 ms |
| Cached first paint, content-visibility | 443 / 446 ms (first paint 26 ms) | 175 ms | 129 ms |
| Partial | 422 / 428 ms | 191 ms | 117 ms |
| **Partial, content-visibility** | **326 / 333 ms** | 123 ms | 91 ms |
| **Cached first paint, partial, content-visibility** | **340 / 349 ms (first paint 26 ms)** | 111 ms | 92 ms |

Partial mounting with content-visibility is now about 100 ms faster than the full mount with content-visibility, and with the cached first paint it meets both targets (150 ms first paint, 400 ms interactive) at a 4× throttle. An earlier run during another project's test suite gave the same order (334 against 482 ms).

Keystroke to painted frame, median / p90, three runs each:

| Position | Full mount | Partial |
| --- | --- | --- |
| Top | 24.8 / 27.5 ms | 18.9 / 21.8 ms |
| Middle | 29.3 / 31.3 ms | 22.8 / 26.3 ms |
| End | 34.3 / 36.7 ms | 26.1 / 28.8 ms |

Typing is faster with partial mounting on, not slower: the per-edit work is now a lookup in the id set and the blocks near the selection, with no decorations to map.

Two things held in the earlier runs:
- Partial mounting halves layout and paint, from about 250 ms to 130 ms.
- About 320–390 ms goes to building the editor, which partial mounting doesn't reach. That time is converting Yjs to ProseMirror (done twice, once to validate and once in the binding) and initialising TipTap.

Next, within the 15-day time box:
1. ~~Re-measure on a quiet machine.~~ Done, above.
2. ~~Measure keystroke latency with partial mounting on.~~ Done, above: faster than the full mount.
3. ~~Turn it on in the app.~~ Done: `apps/web` passes `partial: {}`. See "On in the app" below.
4. Convert Yjs to ProseMirror once: validate the binding's own result instead of converting separately, which saves about 60 ms. No longer needed for the target, but still worth it.

## On in the app (2026-11-27)

`apps/web` mounts pages with `editingExtensions({ partial: {} })`: blocks past the first 200 start dormant.

**Content-visibility stays on dormant blocks only**, as `apps/web/src/styles.css` already had it. Putting it on every top-level block, as the bench's `cv=1` does, broke typing in the app: in Chromium and WebKit, keystrokes typed quickly right after a Markdown shortcut made a new block landed in the wrong place, and the M1 end-to-end test failed. Dormant blocks never hold the cursor, so they are safe.

Timed in the bench with the app's rule written into the page (5,000 blocks, 4× throttle, five runs, median):

| CSS | Interactive | Build editor | Layout and paint |
| --- | --- | --- | --- |
| Partial, no content-visibility | 425 ms | 190 ms | 117 ms |
| **Partial, content-visibility on dormant blocks (the app)** | **330 ms** | 138 ms | 77 ms |
| Partial, content-visibility on every block | 335 ms | 125 ms | 95 ms |
| Full mount, content-visibility on every block | 432 ms | 187 ms | 133 ms |

The app's rule is as fast as content-visibility everywhere. (A style added from a Playwright init script is dropped while the page parses, and one added at `DOMContentLoaded` lands mid-mount and forces a full layout; the rule has to be in the HTML, which the script did by rewriting the page response.)

Waking on scroll uses IntersectionObserver, which the unit tests' DOM lacks, so the bench's end-to-end suite checks it in Chromium and WebKit: scrolling halfway down a 1,000-block page wakes the block in view, and typing at the end lands in real content.
