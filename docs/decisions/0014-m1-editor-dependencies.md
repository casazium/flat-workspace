# 0014: M1 editor app dependencies

- Status: accepted
- Date: 2026-11-25
- Evidence: [docs/design/m1-editor.md](../design/m1-editor.md), decisions [0005](0005-editor-tiptap.md), [0007](0007-page-bodies.md) and [0012](0012-web-app-stack.md)

## Context

M1 turns the editor and page-body spikes into `apps/web`, `apps/sync` and a minimal `apps/server`. The choices themselves were made in decisions 0005 (TipTap 3 on our own schema) and 0007 (Hocuspocus with our own log, compaction and update gate); this record covers the packages that come with them into product code, and the few that are new. Each is added in the pull request that first uses it, not before.

Rules that apply (CLAUDE.md): only `packages/editor`, `apps/web` and `spikes/` may import `@tiptap/*`; nothing from `@tiptap-pro`; no StarterKit nodes, since every node comes from our schema; licenses on the allowlist, including transitive ones (`pnpm license-audit`).

## Options

Licenses checked with `npm view` on 2026-11-25; transitive licenses are checked by `pnpm license-audit` when each package is installed.

| Need | Package (version) | License | Used in | Note |
| --- | --- | --- | --- | --- |
| Editor core | `@tiptap/core`, `@tiptap/pm` 3.35.0 | MIT | `packages/editor`, `apps/web` | As in spike A; our extensions are generated from our schema |
| Collaboration | `@tiptap/extension-collaboration`, `@tiptap/extension-collaboration-caret` 3.35.0, `@tiptap/y-tiptap` 3.3.1 | MIT | `packages/editor`, `apps/web` | As in spike A |
| Yjs | `yjs` 13.6.33, `y-prosemirror` 1.3.7 | MIT | `packages/editor`, `apps/sync`, `apps/web` | Already in `packages/editor` |
| Page-body sync | `@hocuspocus/server`, `@hocuspocus/provider` 4.9.0 | MIT | `apps/sync`, `apps/web` | Pinned exactly: decision 0007 relies on hook order |
| Local copy | `y-indexeddb` 9.0.12 | MIT | `apps/web` | New. Small and stable, last published 2023 by the Yjs author; the local copy is a cache that the server's state wins over |
| Postgres | `pg` 8.23 | MIT | `apps/sync`, `apps/server` | As in spike C |
| API server | `fastify` 5.12 | MIT | `apps/server` | Planned in the proposal |
| Tokens | Our HS256 code on `node:crypto` | Ours | `apps/sync`, `apps/server` | As in spikes B and C; development sign-in only until M2's Better Auth |
| React bindings | `@tiptap/react` | MIT | Not used | The editor is mounted from `@tiptap/core` inside a React component, as in spike A; revisit if node views need React |
| ORM | Drizzle | Apache-2.0 | Not yet | M1 has two tables, written as plain SQL migrations with a small runner. Drizzle is decided with M2's schema |

## Decision

Use the packages above, at the listed versions, with Hocuspocus and TipTap pinned exactly. `@tiptap/react` and Drizzle are not added in M1.

## Consequences

- Upgrading Hocuspocus or Yjs reruns the gate's fuzz, crash and race tests, as decision 0007 requires.
- `y-indexeddb` is a cache: if it is ever lost or rejected by the server, the page reloads from the server and keeps a local copy of unsaved text (M1 plan, PR 7).
- Revisit `y-indexeddb` if it stops working with a Yjs release, and Drizzle when M2's schema arrives.
