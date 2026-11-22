# Spike A: editor — working log

Goal and checklist: [docs/tasks.md](../tasks.md). This log holds measurements and findings as they come in; the decision record is written at the end.

## 1. Yjs storage path, no editor (2026-11-22)

`pnpm bench:yjs` loads the generated page into a Y.Doc, encodes it as one update, decodes it, and reads it back through `parseDoc`. Every run checks that the round trip returns an identical document.

Apple M4 Pro, Node 26.13, median / p95 of 10 runs, in ms:

| Blocks | Encoded size | Load into Yjs | Encode | Decode | Read back + validate |
| --- | --- | --- | --- | --- | --- |
| 1,000 | 177 KB | 2.8 / 6.3 | 1.0 / 1.6 | 2.4 / 3.2 | 2.4 / 4.2 |
| 5,000 | 903 KB | 12.0 / 13.6 | 4.9 / 5.4 | 15.7 / 20.9 | 11.8 / 18.1 |
| 20,000 | 3,620 KB | 50.8 / 71.4 | 18.5 / 22.1 | 60.6 / 92.1 | 59.2 / 68.4 |

What this tells us:

- **Opening a cached 5,000-block body costs about 28 ms here** (decode plus read back). That is a small share of the 150 ms first-paint budget on a fast laptop, but phones are often 4–6 times slower, which would put it at roughly 110–170 ms. The editor can't wait for this step before painting: the plan to paint cached HTML first and mount the editor afterwards is needed, not optional.
- **The body is about 180 bytes per block** before any edit history. Pages that have been edited for months will be larger, and snapshot compaction (Spike C) has to keep them in check.
- **900 KB per large page matters on first load** over a network. Cached pages avoid it, but a first open on a slow connection will be slow. Measure compressed transfer size in Spike C.
- **The Yjs path scales linearly** from 1,000 to 20,000 blocks, with no cliff.
- These numbers are fresh documents in Node. Browser numbers, with an editor attached, come next and are what the pass/fail targets apply to.

Findings so far (also in decision record 0003):

- ProseMirror doesn't enforce required attributes when a stored node omits `attrs`; `parseDoc` does.
- Content read back from Yjs is untrusted (it can come from any client), so `yDocToDoc` always validates. Tests cover a remote client adding an unsafe link card, duplicating a block id, inserting an unknown node type and nesting badly.

## 2. Lexical can't use our stored format (2026-11-22)

Read from the `@lexical/yjs` 0.53 source (`src/Bindings.ts`):

- The standard binding keeps the page in a top-level Y.XmlText named `root`, holding Lexical nodes with Lexical's own properties (`__type`, format, indent and so on).
- The experimental v2 binding uses a Y.XmlElement root with Lexical node names.
- Neither reads a Y.XmlFragment holding a ProseMirror schema, which is our stored format.

So Lexical would mean either storing Lexical's layout (which breaks the rule that the format is ours) or writing and maintaining our own Lexical–Yjs binding. TipTap's collaboration extension uses `@tiptap/y-tiptap`, a fork of y-prosemirror that reads our format as is. **Lexical is set aside** unless TipTap turns out to be unworkable, which it isn't (below).

## 3. TipTap in the browser (2026-11-22)

`spikes/editor-bench` is a Vite app that loads the stored Y.Doc and mounts TipTap 3.35 on it.

- **TipTap is built from our schema.** `schemaExtensions()` generates TipTap nodes and marks from `packages/editor`'s schema; StarterKit isn't used. Tests confirm TipTap's schema has exactly our nodes, marks, content rules, attributes and HTML output. One unavoidable difference: TipTap gives every attribute a default, so it can't make attributes required. `parseDoc` stays the gate, and `mountEditor` validates before TipTap sees anything.
- **Modes measured:** `tiptap` (decode, validate, mount), `cached` (paint the stored HTML of the first 60 blocks, then mount), and each again with CSS `content-visibility: auto` on blocks (`+cv`).
- **Method:** production build served by `vite preview`; Playwright, headless; 10 measured runs per row after one warm-up; median / p95. Keystroke latency is from `beforeinput` to the next painted frame, 18 keys at each position. Apple M4 Pro. CPU throttling uses Chromium's DevTools emulation; WebKit has no equivalent.

### Results at 5,000 blocks, no throttling

| Browser | Mode | First paint (ms) | Interactive (ms) | Heap (MB) | Meets 150 / 400 ms |
| --- | --- | --- | --- | --- | --- |
| chromium | tiptap | 139.4 / 141.7 | 139.4 / 141.7 | 53.1 | yes |
| chromium | cached | 10.5 / 10.6 | 145.9 / 147.1 | 51.6 | yes |
| chromium | tiptap+cv | 106.5 / 108 | 106.5 / 108 | 53.2 | yes |
| chromium | cached+cv | 6.6 / 6.8 | 109.6 / 125.6 | 51.4 | yes |
| webkit | tiptap | 135 / 136 | 135 / 136 | n/a | yes |
| webkit | cached | 6.5 / 7 | 133 / 135 | n/a | yes |
| webkit | tiptap+cv | 130.5 / 134 | 130.5 / 134 | n/a | yes |
| webkit | cached+cv | 7 / 7 | 133 / 136 | n/a | yes |

Where the time goes (median ms): decode 18–20, validate 9–10, build the editor 35–67, layout and paint 31–72. Chromium spends more building the editor; WebKit spends more on layout.

### Results at 5,000 blocks, Chromium with 4× CPU throttling (roughly a mid-range phone)

| Mode | First paint (ms) | Interactive (ms) | Meets 150 / 400 ms |
| --- | --- | --- | --- |
| tiptap | 568.4 / 573.5 | 568.4 / 573.5 | no |
| cached | 27.8 / 28.1 | 581.7 / 588.4 | no (first paint passes) |
| tiptap+cv | 435.6 / 441.5 | 435.6 / 441.5 | no |
| cached+cv | 26.6 / 27.2 | 448 / 454.4 | no (first paint passes) |

| Mode | Decode | Validate | Build editor | Layout and paint |
| --- | --- | --- | --- | --- |
| tiptap | 65.3 | 42.5 | 273.7 | 186.6 |
| cached+cv | 69.1 | 43.3 | 172.6 | 136.3 |

### Keystroke latency (median / p95 ms)

| Position | Chromium | WebKit | Chromium, 4× throttle |
| --- | --- | --- | --- |
| top | 12.8 / 18.3 | 12.5 / 19 | 28.5 / 31.5 |
| middle | 15.2 / 18.8 | 10 / 18 | 33.6 / 35.8 |
| end | 16 / 17.3 | 11.5 / 20 | 38.7 / 40.3 |

### What this tells us

- **TipTap is viable.** It reads our stored format directly, typing is fast everywhere (under 20 ms on desktop, under 40 ms throttled, against BlockNote's 32–40 ms reference), and it uses about 52 MB of heap for 5,000 blocks.
- **Desktop meets both targets at 5,000 blocks**, in both browsers, in every mode.
- **Phone-class CPUs don't, with any full mount.** The cached path gets first paint to about 28 ms, but the editor isn't usable until about 450–580 ms. Building ProseMirror's DOM for every block is the largest cost, then layout.
- **`content-visibility` is a cheap partial win**: about 23% faster in Chromium, little change in WebKit. Worth keeping, not sufficient.
- **To meet 400 ms on phones, the editor must not build all 5,000 blocks up front.** That's the fallback already in the plan (render the visible part, mount the rest later). ProseMirror has no built-in virtualization, so this needs design work in M1. Options to evaluate: mount the editor on the first screenful and stream the rest in during idle time; keep off-screen blocks as cached read-only HTML until scrolled to; or move decode and validation (about 110 ms throttled) into a Web Worker, which saves time but not enough on its own.
- **Validation could get cheaper too:** pages already validated when they were last synced could skip full validation on open, checking only incoming updates. That's about 43 ms throttled.

### Bugs the tests caught

- **Pasting a `javascript:` or `data:` link created a live link.** The schema's HTML parsing accepted any `href`; stored documents were protected by `parseDoc`, but paste bypassed it. Fixed: the link mark's parse rule drops unsafe URLs and keeps the text. Unit and Playwright tests cover both browsers.
- **TipTap's `focus()` command defers focus to the next animation frame** on desktop, so keystrokes sent right after it were lost in Chromium. The harness focuses synchronously with `view.focus()`. The product editor will need the same care for keyboard shortcuts that move focus.

## 4. Still to do

- Two clients editing through a local Hocuspocus server: merges and cursor presence.
- Comments anchored to block ids, page-history hooks, slash menu and drag handles: estimate the custom work.
- Write the decision record. The likely outcome: TipTap, with a partial-mount design for long pages added to M1.
