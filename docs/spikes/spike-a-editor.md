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

## 2. Browser harness (next)

Plan:

1. `spikes/editor-bench`: a Vite app with two pages, `/tiptap` and `/lexical`. Each loads the same encoded Y.Doc and binds an editor to it. A third page, `/cached`, paints the stored HTML of the visible blocks and then mounts TipTap, to test the fast-open path.
2. TipTap 3 binds through `@tiptap/extension-collaboration` (y-prosemirror) with our schema, not StarterKit's.
3. Lexical binds through `@lexical/yjs`. Lexical has its own node model, so this needs a mapping between our schema and Lexical nodes. How much work that is counts against Lexical.
4. A local Hocuspocus server serves the document for the two-client merge and presence test.
5. Playwright drives Chromium and WebKit, 10 runs each, and records first paint, time to interactive, keystroke latency at the top, middle and end of the page, and memory.
6. Everything in the harness gets positive and negative tests and meets the coverage floor, like the rest of the repo.

Dependencies to add, all MIT (checked with npm on 2026-11-22): `@tiptap/core` and `@tiptap/extension-collaboration` 3.35, `lexical` and `@lexical/yjs` 0.53, `@hocuspocus/server` and `@hocuspocus/provider` 4.9, Vite, and Playwright with its browser downloads.
