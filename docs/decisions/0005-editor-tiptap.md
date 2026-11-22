# 0005: Editor: TipTap 3 on our own schema

- Status: accepted
- Date: 2026-11-22
- Evidence: [docs/spikes/spike-a-editor.md](../spikes/spike-a-editor.md), `spikes/editor-bench`

## Context

Spike A compared TipTap 3 and Lexical for a page editor that stores page bodies in our own format: a Yjs document holding our ProseMirror schema (decision 0003). Targets on a 5,000-block page: first paint under 150 ms and interactive under 400 ms, with fast typing.

## Options

| Option | License | Reads our stored format | Desktop, 5,000 blocks | 4× throttled CPU | Typing (median) |
| --- | --- | --- | --- | --- | --- |
| TipTap 3.35 built from our schema | MIT | Yes, through `@tiptap/y-tiptap` | Meets both targets in Chromium and WebKit | Fails: ~450–580 ms to interactive | 10–16 ms desktop, 28–39 ms throttled |
| Lexical 0.53 | MIT | No: both Yjs bindings use Lexical's own layout | Not measured | Not measured | Not measured |

## Decision

**TipTap 3, generated from our schema in `packages/editor`.** StarterKit isn't used, so TipTap stays a wrapper and our format stays ours. Lexical is set aside: adopting it would mean storing Lexical's Yjs layout, which breaks decision 0003, or writing our own binding.

Two-browser tests through a local Hocuspocus server confirm live typing, merged concurrent edits (including two users typing at the same spot), late joiners, room isolation, and caret presence for three users. All of this ran in Chromium and WebKit.

## Conditions this decision comes with

1. **Partial mounting for long pages (M1).** A full mount of 5,000 blocks misses the 400 ms target on phone-class CPUs. Building ProseMirror's DOM is the biggest cost, then layout. Keep the cached-HTML first paint (about 28 ms throttled) and `content-visibility` (about 23% faster in Chromium), and design partial mounting.
2. **Validate every stored or synced document.** `mountEditor` refuses any body that fails `parseDoc`, because TipTap's schema can't mark attributes as required. The spike's server detects invalid updates after they're applied. Rejecting them before they spread is Spike C's job.
3. **Paste is a separate path.** Link parsing drops unsafe URLs (fixed in this spike after a test caught `javascript:` links surviving paste). Any new parse rule needs the same scrutiny.
4. **Focus synchronously.** TipTap's `focus()` waits a frame, and keystrokes sent right after it were lost in Chromium.
5. **Boundaries.** `pnpm boundaries` fails CI if anything outside `packages/editor`, `apps/web` or `spikes/` imports `@tiptap/*`. `pnpm license-audit` blocks `@tiptap-pro/*`.

## Custom work we take on

Estimates in engineer-days, for one engineer with Claude Code. They are judgments from the spike, not measurements, and should be re-estimated at M1 planning.

| Feature | Building blocks (all MIT) | Estimate | Notes |
| --- | --- | --- | --- |
| Partial mounting of long pages | ProseMirror, our schema | 10–15 days | Largest and least certain item; needs its own design |
| Block id assignment | `@tiptap/extension-unique-id` or our own plugin | 1–2 days | Our schema already has the `id` attribute; check the extension adds no attributes of its own |
| Comments anchored to blocks | Block ids; Yjs relative positions for text ranges; rows in Postgres | 8–10 days | Replaces TipTap Pro comments |
| Page history and restore | Yjs snapshots (Spike C), y-prosemirror's snapshot rendering | 6–8 days | Replaces TipTap Pro history |
| Slash menu | `@tiptap/suggestion` | 3–4 days | Positioning and filtering from the library; UI ours |
| Drag handles | `@tiptap/extension-drag-handle` | 2–3 days | Free since TipTap 3 |
| Collaboration carets | `@tiptap/extension-collaboration-caret` | Done in spike | Names render as text nodes, so names can't inject markup |

## Revisit if

- Partial mounting can't reach 400 ms on phone-class CPUs within its M1 time box.
- TipTap changes license, or moves a feature we depend on into Pro. The license audit catches the first; we would stay on the last MIT release.
- `@tiptap/y-tiptap` stops reading the y-prosemirror layout. A round-trip test in `spikes/editor-bench` covers this.
