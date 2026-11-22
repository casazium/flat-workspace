# 0003: Our own document schema on prosemirror-model

- Status: accepted
- Date: 2026-11-22

## Context

CLAUDE.md requires that the stored document format be ours, not an editor's, so that TipTap could be replaced without migrating data. Spike A compares TipTap 3 and Lexical; both need a schema to load the same 5,000-block page.

## Options

| Option | License | For | Against |
| --- | --- | --- | --- |
| prosemirror-model 1.25 | MIT | The format TipTap and y-prosemirror build on; small; stable for years | Lexical needs a mapping layer to read it |
| TipTap's StarterKit schema | MIT | No work | Ties the stored format to TipTap, which the rule forbids |
| A format of our own with no library | n/a | No dependency | Reinvents node validation and content expressions |

## Decision

- `packages/editor/src/schema.ts` defines our schema with `prosemirror-model` (MIT, checked with npm on 2026-11-22). Block names match `@workspace/schema` exactly, and a test enforces that.
- Every block node has an `id` attribute so comments can anchor to blocks outside the Yjs document.
- `parseDoc` validates stored documents beyond the schema: safe URLs only (http, https, mailto), heading levels 1–3, required references, unique block ids.
- The inline code mark is named `inlineCode`, because ProseMirror forbids a node and a mark sharing the name `code`.

## Finding during testing

ProseMirror does not enforce required attributes when a stored node omits its `attrs` object entirely; it fills them with `null`. `parseDoc` therefore checks every required attribute itself, and tests cover the omitted-attrs case. Never load stored documents with `schema.nodeFromJSON` alone.

## Yjs storage

A page body is a Y.Doc whose XmlFragment `body` holds this schema, written and read through `y-prosemirror` 1.3 (MIT) and `yjs` 13.6 (MIT). `yDocToDoc` validates everything it reads with `parseDoc`, because Yjs updates can come from any client.

## Consequences

- Spike A's Lexical binding must map to and from this schema; how much work that takes is part of the comparison.
